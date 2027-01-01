"""Phone access for the desktop app (docs/AUTH.md, "Phone access").

Off by default. When the owner turns it on, a second listener answers on this
computer's address on the local network, beside the loopback one the app window
uses. It serves the same app, but through a gate: only the routes a paired phone
needs, no browser pages from elsewhere, and (in AuthMiddleware) only a paired
device's bearer token. The launch token neither works nor is needed there.

Extras, each off until chosen: keeping the computer awake; an HTTPS address through
the person's own Tailscale; and an HTTPS address through the hosted relay
(relay_access.py). Each of the last two has its own listener that only loopback can
reach, behind the same gate.
"""

import asyncio
import contextlib
import ipaddress
import json
import logging
import os
import secrets
import socket
from collections.abc import Callable
from pathlib import Path

import uvicorn
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.auth import live, policy, request_info
from app.desktop import profile
from app.desktop.keep_awake import KeepAwake
from app.desktop.relay_access import RelayConnector
from app.desktop.tailscale import Tailscale, TailscaleError

logger = logging.getLogger("dots.phone_access")

PORT = 47821
REMOTE_LOCAL_PORT = 47822
SETTINGS_FILE = "phone-access.json"
ADDRESS_CHECK_SECONDS = 15
MAX_CONNECTIONS = 64

_PUBLIC = frozenset(
    (method, f"{policy.API}{path}")
    for method, path in (
        ("GET", "/auth/status"),
        ("GET", "/health"),
        ("GET", "/version"),
        ("POST", "/auth/pair"),
        ("POST", "/auth/logout"),
    )
)
_LOCAL_NETWORKS = tuple(ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def is_public(method: str, path: str) -> bool:
    return (method, path) in _PUBLIC


def reachable(method: str, path: str) -> bool:
    """An allowlist: public pairing calls, and what a paired phone's scopes cover."""
    return is_public(method, path) or policy.required_scope(method, path) in ("chat", "files", "manage")


def lan_address() -> str | None:
    """This computer's private IPv4 address on the network it would send from.
    Connecting a UDP socket picks the interface without sending anything."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 9))
            found = probe.getsockname()[0]
        address = ipaddress.ip_address(found)
    except (OSError, ValueError):
        return None
    # The phone app accepts plain HTTP only inside these ranges.
    return found if any(address in network for network in _LOCAL_NETWORKS) else None


class PhoneGate:
    """What stands between the network and the app."""

    def __init__(self, app: ASGIApp, authority: str, scheme: str = "http") -> None:
        self.app = app
        self.authority = authority  # "192.168.1.10:47821"
        self.origin = f"{scheme}://{authority}"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return
        refusal = self._refusal(scope)
        if refusal is not None:
            status, code, message = refusal
            await JSONResponse({"detail": {"error_code": code, "message": message}}, status_code=status)(scope, receive, send)
            return
        await self.app({**scope, profile.PHONE_SCOPE_KEY: True}, receive, send)

    def _refusal(self, scope: Scope) -> tuple[int, str, str] | None:
        # Only the exact address we published: a name pointed at this machine (DNS rebinding) is refused.
        if request_info.header_values(scope, b"host") != [self.authority]:
            return (421, "untrusted_host", "This computer does not answer to that address.")
        origins = request_info.header_values(scope, b"origin")
        if origins and origins != [self.origin]:
            return (403, "untrusted_origin", "Requests from this page's address are not allowed.")
        if not reachable(scope["method"].upper(), scope["path"]):
            return (404, "not_found", "Not available to a phone.")
        return None


class _Server(uvicorn.Server):
    @contextlib.contextmanager
    def capture_signals(self):
        yield  # the app window's server owns the process's signals


class _Listener:
    """One served socket. `open` raises OSError when the port is taken."""

    def __init__(self) -> None:
        self._server: _Server | None = None
        self._serving: asyncio.Task | None = None
        self.port = 0

    @property
    def alive(self) -> bool:
        return self._serving is not None and not self._serving.done()

    def open(self, app: ASGIApp, host: str, port: int) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if os.name != "nt":  # on Windows this would let another program share the port
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((host, port))
        except OSError:
            sock.close()
            raise
        self.port = sock.getsockname()[1]
        if isinstance(app, PhoneGate) and app.authority.endswith(":0"):
            app.authority = f"{host}:{self.port}"
            app.origin = f"http://{app.authority}"
        self._server = _Server(
            uvicorn.Config(
                app,
                lifespan="off",
                ws="none",
                log_config=None,
                access_log=False,
                server_header=False,
                proxy_headers=False,
                limit_concurrency=MAX_CONNECTIONS,
                timeout_graceful_shutdown=2,
            )
        )
        self._serving = asyncio.create_task(self._server.serve(sockets=[sock]))

    async def close(self) -> None:
        server, serving = self._server, self._serving
        self._server = self._serving = None
        if server is None or serving is None:
            return
        live.close_all_sessions()
        server.should_exit = True
        await asyncio.gather(serving, return_exceptions=True)


class PhoneAccess:
    CHOICES = ("enabled", "keep_awake", "remote", "relay")

    def __init__(
        self, app: ASGIApp, data_dir: Path, *, port: int = PORT, remote_local_port: int = REMOTE_LOCAL_PORT,
        address: Callable[[], str | None] = lan_address, tailscale: Tailscale | None = None,
        awake: KeepAwake | None = None, connector: Callable[[str, str], RelayConnector] = RelayConnector,
    ) -> None:
        self.app = app
        self.file = data_dir / SETTINGS_FILE
        self.port = port
        self.remote_local_port = remote_local_port
        self._address = address
        self.tailscale = tailscale or Tailscale()
        self.awake = awake or KeepAwake()
        self.choices = dict.fromkeys(self.CHOICES, False)
        self.served = False  # `tailscale serve` was asked to forward to us and not yet told to stop
        self.error: str | None = None
        self.remote_error: str | None = None
        self.url: str | None = None
        self.remote_url: str | None = None
        self._local = _Listener()
        self._remote = _Listener()
        self._connect = connector
        self._relay = _Listener()
        self._connector: RelayConnector | None = None
        self.device = secrets.token_urlsafe(24)  # names this desktop to the relay; kept once saved
        self._watcher: asyncio.Task | None = None
        self._lock = asyncio.Lock()

    def state(self) -> dict[str, object]:
        return {
            **self.choices, "url": self.url, "error": self.error,
            "remote_url": self.remote_url, "remote_error": self.remote_error,
            "relay_url": self._connector.url if self._connector else None,
            "relay_error": self._connector.error if self._connector else None,
        }

    async def start(self) -> None:
        """Open the local listener now. Tailscale can be slow, so the watcher does that in the background."""
        try:
            saved = json.loads(self.file.read_text(encoding="utf-8"))
            self.choices = {name: saved.get(name) is True for name in self.CHOICES}
            self.served = saved.get("served") is True
            if isinstance(saved.get("device"), str):
                self.device = saved["device"]
        except (OSError, ValueError, AttributeError):
            pass
        async with self._lock:
            await self._sync_local()
        self._watcher = asyncio.create_task(self._watch())

    async def stop(self) -> None:
        if self._watcher is not None:
            self._watcher.cancel()
            await asyncio.gather(self._watcher, return_exceptions=True)
            self._watcher = None
        async with self._lock:
            await self._close_relay()
            await self._close_remote()
            await self._close_local()
            self.awake.set(False)

    async def update(self, **changes: bool) -> None:
        self.choices.update({name: value for name, value in changes.items() if name in self.CHOICES})
        self._save()
        await self.sync()

    async def sync(self) -> None:
        """Make what is running match the choices and the computer's present network."""
        async with self._lock:
            await self._sync_local()
            if self.choices["enabled"] and self.choices["remote"]:
                await self._sync_remote()
            else:
                self.remote_error = None
                await self._close_remote()
            if self.choices["enabled"] and self.choices["relay"]:
                await self._sync_relay()
            else:
                await self._close_relay()

    async def _sync_relay(self) -> None:
        if self._connector is not None and self._relay.alive:
            return
        await self._close_relay()
        self._relay.open(PhoneGate(self.app, "127.0.0.1:0"), "127.0.0.1", 0)
        self._connector = self._connect(self.device, f"http://127.0.0.1:{self._relay.port}")

    async def _close_relay(self) -> None:
        connector, self._connector = self._connector, None
        if connector is not None:
            await connector.close()
        await self._relay.close()

    def _save(self) -> None:
        temporary = self.file.with_suffix(".tmp")
        temporary.write_text(json.dumps({**self.choices, "served": self.served, "device": self.device}), encoding="utf-8")
        os.replace(temporary, self.file)

    async def _watch(self) -> None:
        while True:
            try:
                await self.sync()
            except Exception:  # noqa: BLE001
                logger.exception("phone access could not follow the network")
            await asyncio.sleep(ADDRESS_CHECK_SECONDS)

    async def _sync_local(self) -> None:
        enabled = self.choices["enabled"]
        self.awake.set(enabled and self.choices["keep_awake"])
        if not enabled:
            await self._close_local()
            self.error = None
            return
        host = self._address()
        wanted = f"http://{host}:{self.port}" if host else None
        if wanted and wanted == self.url and self._local.alive:
            return
        await self._close_local()
        if host is None:
            self.error = "no_network"
            return
        try:
            self._local.open(PhoneGate(self.app, f"{host}:{self.port}"), host, self.port)
        except OSError:
            self.error = "port_unavailable"
            return
        self.url, self.error = wanted, None
        logger.info("phone access is listening on %s", wanted)

    async def _close_local(self) -> None:
        self.url = None
        await self._local.close()

    async def _sync_remote(self) -> None:
        try:
            authority = f"{await self.tailscale.name()}:{self.port}"
            if self.remote_url == f"https://{authority}" and self._remote.alive:
                return
            await self._close_remote()
            try:
                self._remote.open(PhoneGate(self.app, authority, "https"), "127.0.0.1", self.remote_local_port)
            except OSError:
                self.remote_error = "port_unavailable"
                return
            self.served = True
            self._save()
            await self.tailscale.serve(self.port, self.remote_local_port)
        except TailscaleError as exc:
            await self._close_remote()
            self.remote_error = str(exc)
            return
        self.remote_url, self.remote_error = f"https://{authority}", None

    async def _close_remote(self) -> None:
        self.remote_url = None
        # Stop forwarding before the port is free for another program to take.
        if self.served:
            try:
                await self.tailscale.unserve(self.port)
            except TailscaleError:
                logger.warning("tailscale serve could not be turned off for port %s", self.port)
            else:
                self.served = False
                self._save()
        await self._remote.close()
