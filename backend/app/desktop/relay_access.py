"""The desktop's end of the phone relay in the hosted account service.

It connects outwards, so nothing on this computer listens to the internet. Each request a phone sends arrives on
that stream and is replayed against a loopback listener behind the same gate as the network one, so a phone still
has to be paired and still reaches only the phone routes. The relay ends TLS and so can read what passes through.
"""

import asyncio
import base64
import json
import logging
from collections.abc import Callable
from urllib.parse import quote, urlsplit

import httpx

logger = logging.getLogger("dots.phone_access")

TRUSTED_HOSTS = ("suparagent.ai", "staging.suparagent.ai")
REQUEST_HEADERS = ("authorization", "content-type", "accept", "last-event-id", "user-agent")
RESPONSE_HEADERS = ("content-type", "cache-control", "retry-after", "content-disposition")
MAX_LINE = 20 * 1024 * 1024       # one request, body included
PIECE = 512 * 1024
MAX_AT_ONCE = 32
RETRY_SECONDS = (2, 5, 15, 30, 60)


def account_session() -> tuple[str, str] | None:
    """(the phone relay's address, the account token), or None when nobody is signed in."""
    try:
        from app.desktop import account

        found = account.get_manager().relay_credentials()
    except Exception:  # noqa: BLE001
        return None
    if not found:
        return None
    base = found[0].removesuffix("/relay") + "/phone-relay"
    return (base, found[1]) if trusted(base) else None


def trusted(url: str) -> bool:
    """The account token goes only to the hosted service, or to a loopback development server."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    if parts.username or parts.password or parts.query or parts.fragment:
        return False
    if parts.scheme == "https":
        return parts.hostname in TRUSTED_HOSTS and port in (None, 443)
    return parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost")


class RelayConnector:
    def __init__(
        self, device: str, local_url: str,
        session: Callable[[], tuple[str, str] | None] = account_session,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.device, self.local_url, self._session, self._transport = device, local_url, session, transport
        self.url: str | None = None          # the address a phone uses, while connected
        self.error: str | None = None
        self._tasks: dict[str, asyncio.Task] = {}
        self._task = asyncio.create_task(self._run())

    async def close(self) -> None:
        self._task.cancel()
        await asyncio.gather(self._task, return_exceptions=True)

    async def _run(self) -> None:
        failures = 0
        while True:
            session = self._session()
            if session is None:
                self.error = "relay_signed_out"
            else:
                try:
                    if await self._connected(*session):
                        failures = 0
                    self.error = "relay_unreachable"
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001  (never log a token, an address or a body)
                    logger.warning("phone relay connection failed: %s", type(exc).__name__)
                    self.error = "relay_unreachable"
            self.url = None
            await asyncio.sleep(RETRY_SECONDS[min(failures, len(RETRY_SECONDS) - 1)])
            failures += 1

    async def _connected(self, base: str, token: str) -> bool:
        """Serve one connection until it ends. True when it got as far as being ready."""
        ready = False
        auth = {"Authorization": f"Bearer {token}"}
        timeout = httpx.Timeout(15.0, read=70.0)  # a keep-alive comes every 20 seconds
        async with httpx.AsyncClient(transport=self._transport, timeout=timeout, trust_env=True) as relay, \
                httpx.AsyncClient(timeout=httpx.Timeout(15.0, read=None), trust_env=False) as local:
            try:
                async with relay.stream("GET", f"{base}/stream", params={"device": self.device}, headers=auth) as stream:
                    stream.raise_for_status()
                    event = ""
                    async for line in stream.aiter_lines():
                        if len(line) > MAX_LINE:
                            break
                        if line.startswith("event: "):
                            event = line[7:]
                        elif line.startswith("data: "):
                            data = json.loads(line[6:])
                            if event == "ready":
                                ready = self._ready(base, data.get("public_url"))
                                if not ready:
                                    break
                            elif event == "cancel":
                                task = self._tasks.get(data.get("id"))
                                if task:
                                    task.cancel()
                            elif event == "request" and len(self._tasks) < MAX_AT_ONCE:
                                self._start(relay, local, base, auth, data)
            finally:
                self.url = None
                tasks = list(self._tasks.values())
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        return ready

    def _ready(self, base: str, public_url: object) -> bool:
        if not isinstance(public_url, str) or not trusted(public_url) or urlsplit(public_url).netloc != urlsplit(base).netloc:
            return False
        self.url, self.error = public_url, None
        return True

    def _start(self, relay, local, base: str, auth: dict, data: dict) -> None:
        exchange = data["id"]
        task = asyncio.create_task(self._answer(relay, local, f"{base}/responses/{quote(exchange, safe='')}", auth, data))
        self._tasks[exchange] = task
        task.add_done_callback(lambda done: self._tasks.pop(exchange, None))

    async def _answer(self, relay, local, reply_url: str, auth: dict, data: dict) -> None:
        headers = {**auth, "X-Relay-Device": self.device}
        head: dict[str, str] = {}
        pieces: asyncio.Queue = asyncio.Queue(maxsize=32)

        async def send(piece: bytes, final: bool) -> bool:
            response = await relay.post(reply_url, params={"final": int(final)}, content=piece, headers={**headers, **head})
            head.clear()
            return response.status_code == 204

        async def read(response: httpx.Response) -> None:
            try:
                async for chunk in response.aiter_raw():
                    for start in range(0, len(chunk), PIECE):
                        await pieces.put(chunk[start:start + PIECE])
            finally:
                await pieces.put(None)

        try:
            path = data["path"]
            if not path.startswith("/api/v1/"):
                return
            url = f"{self.local_url}{quote(path)}" + (f"?{data['query']}" if data.get("query") else "")
            wanted = {k: v for k, v in data.get("headers", {}).items() if k in REQUEST_HEADERS}
            wanted["accept-encoding"] = "identity"
            async with local.stream(data["method"], url, headers=wanted, content=base64.b64decode(data["body"])) as response:
                kept = {k: v for k, v in response.headers.items() if k in RESPONSE_HEADERS}
                head.update({"X-Relay-Status": str(response.status_code),
                             "X-Relay-Headers": base64.b64encode(json.dumps(kept).encode()).decode()})
                reader = asyncio.create_task(read(response))
                try:
                    # The status goes at once; after that, whatever arrived while the last piece was on its way goes
                    # together, so a fast answer does not become one request per word.
                    if not await send(b"", False):
                        return
                    done = False
                    while not done:
                        piece = await pieces.get()
                        buffer = bytearray()
                        while piece is not None:
                            buffer += piece
                            if pieces.empty() or len(buffer) >= PIECE:
                                break
                            piece = pieces.get_nowait()
                        done = piece is None
                        if not await send(bytes(buffer), done):
                            return
                finally:
                    reader.cancel()
                    await asyncio.gather(reader, return_exceptions=True)
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            logger.warning("phone relay could not answer a request: %s", type(exc).__name__)
