"""Zero-token HTTP pre-check for scheduled 24/7 routines.

Allows a scheduled routine to specify `schedule_spec["pre_check"] = {"url": "https://...", "last_hash": "..."}`
so repeated polling ticks skip invoking any LLM turn when remote content has not changed.
"""

from __future__ import annotations

import hashlib
import ipaddress
import socket
from urllib.parse import urlsplit

import httpx

from app.core.config import settings

MAX_PRECHECK_BYTES = 1_048_576
PRECHECK_TIMEOUT_SECONDS = 10.0


def _is_public_https(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or len(text) > 2048:
        return None
    parsed = urlsplit(text)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        return None
    host = parsed.hostname.strip().lower()
    if host in {"localhost"} or host.endswith(".local"):
        return None
    try:
        infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
    except OSError:
        return None
    if not infos:
        return None
    for info in infos:
        addr_text = info[4][0].split("%")[0]
        try:
            ip = ipaddress.ip_address(addr_text)
        except ValueError:
            return None
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            return None
    return text


async def check_unchanged(schedule_spec: dict | None) -> tuple[bool, str | None]:
    """Return `(unchanged, new_hash)` for a routine with `schedule_spec["pre_check"]`.

    Returns `(False, None)` when no valid pre-check URL is configured or the request fails.
    """
    if not isinstance(schedule_spec, dict):
        return False, None
    cfg = schedule_spec.get("pre_check")
    if not isinstance(cfg, dict):
        return False, None
    url = _is_public_https(cfg.get("url"))
    if not url:
        return False, None
    prev_hash = cfg.get("last_hash") if isinstance(cfg.get("last_hash"), str) else None
    try:
        async with httpx.AsyncClient(
            timeout=PRECHECK_TIMEOUT_SECONDS,
            verify=settings.SSL_CERT_FILE or True,
            follow_redirects=False,
        ) as client:
            response = await client.get(url)
            if not 200 <= response.status_code < 300:
                return False, None
            body = response.content[: MAX_PRECHECK_BYTES + 1]
    except (httpx.HTTPError, OSError):
        return False, None
    if len(body) > MAX_PRECHECK_BYTES:
        return False, None
    digest = hashlib.sha256(body).hexdigest()
    if prev_hash is not None and digest == prev_hash:
        return True, digest
    return False, digest
