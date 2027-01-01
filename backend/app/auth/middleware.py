"""Authentication for every request (docs/AUTH.md).

Pure ASGI, like LaunchAuthMiddleware, so a route added later is covered without
anyone remembering a dependency, and a refused request for a path that does not
exist looks the same as one that does.

Order of checks:
1. The desktop profile: LaunchAuthMiddleware already demanded the launch token,
   so this middleware steps aside and the request acts as the owner.
2. Host must be in TRUSTED_HOSTS (DNS rebinding), and Origin, when present,
   must be the frontend's or this server's own.
3. Public routes pass (health, sign-in, pairing exchange, the Boat hook).
   A hosted deployment's resolver (auth/tenancy.py), when registered, replaces step 4 and 5.
4. A presented credential decides: a bearer token for a paired device, the
   session cookie for a browser. An invalid one is refused; it never falls back
   to loopback trust. A cookie write needs the CSRF header.
5. No credential: loopback trust, only when LOOPBACK_TRUST allows it.
"""

import hmac
import json
import logging

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.auth import credentials, grant, live, people, request_info, store, tenancy
from app.db import tenant_schema
from app.auth.policy import Principal, allows, is_public, is_stream, read_only_allows, required_scope
from app.core.config import settings
from app.db.models.auth import AuthSession
from app.desktop import phone_access, profile

logger = logging.getLogger("dots.auth")

COOKIE_NAME = "od_session"
CSRF_HEADER = b"x-csrf-token"
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

DESKTOP_PRINCIPAL = Principal(kind="desktop")
LOOPBACK_PRINCIPAL = Principal(kind="loopback")


def _cookie(scope: Scope, name: str) -> str | None:
    found = None
    for raw in request_info.header_values(scope, b"cookie"):
        for part in raw.split(";"):
            key, sep, value = part.strip().partition("=")
            if sep and key == name:
                if found is not None:
                    return None  # two cookies of our name: refuse to guess
                found = value.strip()
    return found


def _bearer(scope: Scope) -> str | None:
    values = request_info.header_values(scope, b"authorization")
    if len(values) != 1:
        return None
    kind, _, token = values[0].strip().partition(" ")
    return token.strip() if kind.lower() == "bearer" and token.strip() else None


def session_cookie(scope: Scope) -> str | None:
    return _cookie(scope, COOKIE_NAME)


def loopback_trusted(scope: Scope) -> bool:
    mode = settings.LOOPBACK_TRUST
    if mode == "off" or not request_info.loopback_eligible(scope):
        return False
    return mode == "all" or not request_info.from_browser(scope)


def set_principal(scope: Scope, principal: Principal) -> None:
    scope.setdefault("state", {})["auth"] = principal


def principal_of(scope: Scope) -> Principal | None:
    state = scope.get("state") or {}
    return state.get("auth")


async def _refuse(send: Send, status: int, code: str, message: str, *, clear_cookie: bool = False, www_authenticate: str | None = None) -> None:
    body = json.dumps({"detail": {"error_code": code, "message": message}}).encode()
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]
    if status == 401:
        headers.append((b"www-authenticate", (www_authenticate or 'Bearer realm="suparagent"').encode()))
    if clear_cookie:
        headers.append((b"set-cookie", f"{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0".encode()))
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


async def _close_socket(receive: Receive, send: Send) -> None:
    message: Message = await receive()
    if str(message.get("type", "")).endswith(".connect"):
        await send({"type": "websocket.close", "code": 1008})


class AuthMiddleware:
    def __init__(self, app: ASGIApp, session_factory: async_sessionmaker[AsyncSession] | None = None) -> None:
        self.app = app
        self._session_factory = session_factory

    def sessions(self) -> async_sessionmaker[AsyncSession]:
        if self._session_factory is None:
            from app.db.session import AsyncSessionLocal

            self._session_factory = AsyncSessionLocal
        return self._session_factory

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        from_phone = bool(scope.get(profile.PHONE_SCOPE_KEY))
        if profile.active() and not from_phone:
            set_principal(scope, DESKTOP_PRINCIPAL)
            await self.app(scope, receive, send)
            return

        refusal = await (self._authorize_phone(scope) if from_phone else self._authorize(scope))
        if refusal is None:
            principal = principal_of(scope)
            if settings.TENANT_SCHEMAS_ENABLED and principal is not None and principal.tenant_id:
                with tenant_schema.use_tenant(principal.tenant_id):
                    await self._serve(scope, receive, send, principal)
            else:
                await self._serve(scope, receive, send, principal)
        elif scope["type"] == "websocket":
            await _close_socket(receive, send)
        else:
            status, code, message, clear = refusal
            www_auth = None
            if status == 401 and scope.get("path") == "/api/v1/mcp":
                origin = request_info.own_origin(scope)
                if origin:
                    www_auth = f'Bearer realm="suparagent", resource_metadata="{origin}/.well-known/oauth-protected-resource/api/v1/mcp"'
            await _refuse(send, status, code, message, clear_cookie=clear, www_authenticate=www_auth)

    async def _serve(self, scope: Scope, receive: Receive, send: Send, principal: Principal | None) -> None:
        if (
            scope["type"] == "http"
            and principal is not None
            and principal.session_id is not None
            and is_stream(scope.get("method", "GET").upper(), scope.get("path", ""))
        ):
            await live.serve_while_valid(
                self.app, scope, receive, send, principal.session_id, lambda: self._still_signed_in(principal)
            )
        else:
            await self.app(scope, receive, send)

    async def _still_signed_in(self, principal: Principal) -> bool:
        """False once the session is revoked or expired, or its person was removed. A database
        error counts as still signed in: a hiccup must not cut everyone's streams."""
        try:
            async with self.sessions()() as db:
                record = await db.get(AuthSession, principal.session_id)
                if record is None or record.revoked_at is not None or record.expires_at <= store.utcnow():
                    return False
                if principal.person_id is not None:
                    return await people.get_active_person(db, principal.person_id) is not None
                return True
        except Exception:
            return True

    async def _authorize_grant(self, scope: Scope, method: str, path: str) -> tuple[int, str, str, bool] | None:
        """Hosted workspace: only a grant signed by the control plane for this workspace is accepted. No grant, or
        a bad one, is refused; cookies, bearer tokens and loopback trust are not consulted."""
        presented = request_info.header_values(scope, grant.HEADER)
        if len(presented) != 1:
            return (401, "auth_required", "Sign in to use this server.", False)
        try:
            async with self.sessions()() as db:
                principal = await grant.principal_for_grant(db, presented[0].strip())
        except grant.GrantError as exc:
            logger.warning("workspace grant refused: %s", exc)
            return (401, "grant_invalid", "This sign-in is not valid for this workspace.", False)
        needed = required_scope(method, path)
        if not allows(principal.scopes, needed):
            return (403, "scope_denied", "This sign-in cannot do that.", False)
        if principal.read_only and method not in SAFE_METHODS and not read_only_allows(method, path):
            return (403, "read_only", "You can read but not send or change anything here.", False)
        set_principal(scope, principal)
        return None

    async def _authorize_phone(self, scope: Scope) -> tuple[int, str, str, bool] | None:
        """The desktop app's network listener: a paired device's bearer token or nothing. No cookies,
        no loopback trust, and never a session with full access."""
        method = scope.get("method", "GET").upper()
        path = scope.get("path", "")
        if phone_access.is_public(method, path):
            return None
        bearer = _bearer(scope)
        session = None
        if bearer is not None:
            async with self.sessions()() as db:
                session = await store.authenticate(db, bearer, kind="device")
        if session is None:
            return (401, "session_invalid" if bearer else "auth_required", "Pair this device again.", False)
        if "admin" in session.scopes or session.person_id is not None:
            return (403, "scope_denied", "Full access cannot be used from the network.", False)
        needed = required_scope(method, path)
        if not allows(session.scopes, needed):
            return (403, "scope_denied", f"This device needs the {needed} scope for that.", False)
        set_principal(scope, Principal(kind="device", scopes=session.scopes,
                                       session_id=session.id, label=session.label))
        return None

    async def _authorize(self, scope: Scope) -> tuple[int, str, str, bool] | None:
        hostname = request_info.request_hostname(scope)
        if hostname is None or not request_info.host_is_trusted(hostname):
            return (421, "untrusted_host",
                    "This server does not answer to that host name. Add it to TRUSTED_HOSTS.", False)
        origin = request_info.header(scope, b"origin")
        if origin is not None and (
            len(request_info.header_values(scope, b"origin")) != 1
            or not request_info.origin_is_trusted(scope, origin)
        ):
            return (403, "untrusted_origin", "Requests from this page's address are not allowed.", False)

        method = scope.get("method", "GET").upper()
        path = scope.get("path", "")
        if is_public(method, path):
            return None

        if grant.enabled():
            return await self._authorize_grant(scope, method, path)

        resolver = tenancy.principal_resolver()
        if resolver is not None:
            hosted = await resolver(scope)
            if hosted is None:
                return (401, "auth_required", "Sign in to use this server.", False)
            if not allows(hosted.scopes, required_scope(method, path)):
                return (403, "scope_denied", "This sign-in cannot do that.", False)
            set_principal(scope, hosted)
            return None

        bearer = _bearer(scope)
        cookie = session_cookie(scope) if bearer is None else None
        if bearer is not None or cookie is not None:
            async with self.sessions()() as db:
                session = await store.authenticate(
                    db, bearer if bearer is not None else cookie, kind="device" if bearer is not None else "browser"
                )
                person = None
                if session is not None and session.person_id is not None:
                    # A member's rights are their role today, not what the session was made with.
                    person = await people.get_active_person(db, session.person_id)
                    if person is None:
                        session = None
            if session is None:
                return (401, "session_invalid",
                        "This sign-in has expired or was revoked. Sign in or pair this device again.",
                        cookie is not None)
            if cookie is not None and method not in SAFE_METHODS:
                presented = request_info.header_values(scope, CSRF_HEADER)
                expected = credentials.csrf_token_for(cookie)
                if len(presented) != 1 or not hmac.compare_digest(presented[0].encode(), expected.encode()):
                    return (403, "csrf_failed", "Missing or wrong CSRF token. Reload the page.", False)
            scopes = people.person_scopes(person) if person is not None else session.scopes
            needed = required_scope(method, path)
            if not allows(scopes, needed):
                return (403, "scope_denied", f"This device needs the {needed} scope for that.", False)
            if (person is not None and people.person_read_only(person) and method not in SAFE_METHODS
                    and not read_only_allows(method, path)):
                return (403, "read_only", "You can read but not send or change anything here.", False)
            if person is not None:
                set_principal(scope, people.principal_for(person, kind=session.kind, session_id=session.id))
            else:
                set_principal(scope, Principal(kind=session.kind, scopes=session.scopes,
                                               session_id=session.id, label=session.label))
            return None

        if loopback_trusted(scope):
            set_principal(scope, LOOPBACK_PRINCIPAL)
            return None
        if scope.get("type") == "websocket" and path == "/api/v1/chrome/commands" and bearer is None and cookie is None:
            # Extension WebSockets send their bearer token in the first JSON frame instead of headers.
            return None
        return (401, "auth_required", "Sign in to use this server.", False)
