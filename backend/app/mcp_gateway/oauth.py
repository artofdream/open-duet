"""OAuth 2.1 + PKCE S256 + RFC 7591 dynamic registration for outward MCP clients (BL-192 phase 2).

Uses Fernet sealing backed by TOKEN_ENCRYPTION_KEYS for stateless client registrations
and single-use encrypted authorization codes, plus temporary 5-minute AuthSession records
that become lasting only upon successful code exchange.
"""

import base64
import hashlib
import json
import secrets
from datetime import timedelta
from urllib.parse import urlsplit

from fastapi import HTTPException
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import store
from app.core import crypto
from app.core.config import settings
from app.db.models.auth import AuthSession

CODE_TTL_SECONDS = 300  # 5 minutes
CLIENT_MAX_REDIRECT_URIS = 10
_DISALLOWED_SCHEMES = frozenset({"javascript", "data", "file", "vbscript", "blob", "about"})
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "[::1]"})

# Single-use jti tracking in memory; cleaned as entries expire.
_used_codes: dict[str, float] = {}


def reset_used_codes() -> None:
    _used_codes.clear()


def is_valid_redirect_uri(uri: str) -> bool:
    if not isinstance(uri, str) or len(uri) > 1000 or not uri.strip():
        return False
    try:
        parts = urlsplit(uri.strip())
    except ValueError:
        return False
    if parts.fragment:
        return False
    scheme = parts.scheme.lower()
    if not scheme or scheme in _DISALLOWED_SCHEMES:
        return False
    if scheme == "https":
        return bool(parts.netloc)
    if scheme == "http":
        host = (parts.hostname or "").lower()
        return host in _LOOPBACK_HOSTS
    # Native app custom URL scheme (e.g. claude://, cursor://)
    return bool(parts.netloc or parts.path)


def register_client(body: dict) -> dict:
    """Stateless RFC 7591 client registration: seals metadata into client_id."""
    if not isinstance(body, dict):
        raise ValueError("Invalid registration body.")
    raw_uris = body.get("redirect_uris")
    if not isinstance(raw_uris, list) or not (1 <= len(raw_uris) <= CLIENT_MAX_REDIRECT_URIS):
        raise ValueError("redirect_uris must contain between 1 and 10 URIs.")
    uris = [u.strip() for u in raw_uris if isinstance(u, str)]
    if len(uris) != len(raw_uris) or not all(is_valid_redirect_uri(u) for u in uris):
        raise ValueError("One or more redirect_uris are invalid or disallowed.")
    client_name = str(body.get("client_name") or "MCP client")[:80]
    payload = {
        "k": "mcp_client_v1",
        "r": uris,
        "n": client_name,
        "iat": int(store.utcnow().timestamp()),
    }
    client_id = "mc_" + crypto.encrypt(json.dumps(payload, separators=(",", ":")))
    return {
        "client_id": client_id,
        "client_name": client_name,
        "redirect_uris": uris,
        "grant_types": ["authorization_code"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }


def decode_client_id(client_id: str) -> dict | None:
    if not isinstance(client_id, str) or not client_id.startswith("mc_"):
        return None
    try:
        data = json.loads(crypto.decrypt(client_id[3:]))
    except Exception:
        return None
    if not isinstance(data, dict) or data.get("k") != "mcp_client_v1":
        return None
    return data


def _s256_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def validate_authorize_params(
    *,
    client_id: str | None,
    redirect_uri: str | None,
    response_type: str | None,
    code_challenge: str | None,
    code_challenge_method: str | None,
) -> dict:
    """Validate OAuth authorize params; raises ValueError to render inline (never redirect)."""
    if response_type != "code":
        raise ValueError("Only response_type=code is supported.")
    if code_challenge_method != "S256":
        raise ValueError("Only code_challenge_method=S256 is supported.")
    if not code_challenge or len(code_challenge) < 43 or len(code_challenge) > 128:
        raise ValueError("Missing or malformed PKCE code_challenge.")
    client = decode_client_id(client_id or "")
    if client is None:
        raise ValueError("Unknown or invalid client_id.")
    if not redirect_uri or redirect_uri not in client.get("r", []):
        raise ValueError("redirect_uri does not match registered client redirect URIs.")
    return client


async def create_authorization_grant(
    db: AsyncSession,
    *,
    client_id: str,
    redirect_uri: str,
    code_challenge: str,
    scope_choice: str,
    label: str,
) -> str:
    """Create a pending 5-minute AuthSession and return a sealed single-use code."""
    scope = scope_choice if scope_choice in {"mcp", "mcp_write", "mcp_manage"} else "mcp"
    raw_token, session = await store.create_session(
        db, kind="device", label=store.clean_label(label or "OAuth MCP Client"), scopes=store.scopes_for(scope)
    )
    now = store.utcnow()
    # Set short 5-minute TTL until exchanged so uncollected consent expires automatically (S18).
    short_exp = now + timedelta(seconds=CODE_TTL_SECONDS)
    await db.execute(update(AuthSession).where(AuthSession.id == session.id).values(expires_at=short_exp))
    await db.commit()

    payload = {
        "k": "mcp_code_v1",
        "jti": secrets.token_urlsafe(16),
        "cid": client_id,
        "ru": redirect_uri,
        "cc": code_challenge,
        "tok": raw_token,
        "sid": session.id,
        "sc": scope,
        "exp": int(short_exp.timestamp()),
    }
    return crypto.encrypt(json.dumps(payload, separators=(",", ":")))


async def exchange_code(
    db: AsyncSession,
    *,
    code: str,
    client_id: str,
    redirect_uri: str,
    code_verifier: str,
) -> dict:
    """Verify code, PKCE S256 verifier, single-use jti, and activate full session TTL."""
    try:
        data = json.loads(crypto.decrypt(code))
    except Exception:
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "Invalid code."}) from None
    if not isinstance(data, dict) or data.get("k") != "mcp_code_v1":
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "Invalid code."})

    now_ts = store.utcnow().timestamp()
    # Prune expired jtis.
    for old_jti in [j for j, exp in _used_codes.items() if exp < now_ts]:
        del _used_codes[old_jti]

    if float(data.get("exp", 0)) <= now_ts:
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "Code expired."})
    jti = data.get("jti", "")
    if not jti or jti in _used_codes:
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "Code already used."})
    if data.get("cid") != client_id or data.get("ru") != redirect_uri:
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "Client or redirect mismatch."})
    if not code_verifier or _s256_challenge(code_verifier) != data.get("cc"):
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "PKCE verification failed."})

    # Burn the code before any await so two concurrent exchanges cannot both pass the check above.
    _used_codes[jti] = float(data["exp"])
    session = await db.get(AuthSession, data["sid"])
    if session is None or session.revoked_at is not None:
        raise HTTPException(status_code=400, detail={"error": "invalid_grant", "error_description": "Session revoked."})

    full_exp = store.utcnow() + timedelta(days=settings.AUTH_SESSION_DAYS)
    await db.execute(update(AuthSession).where(AuthSession.id == session.id).values(expires_at=full_exp))
    await db.commit()
    return {
        "access_token": data["tok"],
        "token_type": "Bearer",
        "expires_in": settings.AUTH_SESSION_DAYS * 86400,
        "scope": data.get("sc", "mcp"),
    }
