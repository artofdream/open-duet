"""The data helper's long-lived process: watch the mailbox, run each request on the handler, write its response.

One daemon per box. DuckDB lets only one process write a database file, so this process holds every agent's
`data.duckdb` open for as long as it lives and everything else (the agent's MCP shim, the Data tab) goes through it.
A second daemon on the same mailbox refuses to start (an exclusive lock on `daemon.lock`).

Mailbox (all under `mailbox`, see data_remote_protocol): `req/<id>.json` in, `res/<id>.json` out, `daemon.json`
heartbeat. The control plane writes with `write_file`, which is not atomic, so a request that does not parse yet is
given a few seconds to finish arriving before it is answered with an error. Responses are written to a temp name and
renamed. Requests run concurrently, a bounded number at a time; `ping` and `cancel` skip the queue so a saturated
daemon can still be asked to stop work.
"""

from __future__ import annotations

import asyncio
import json
import os
import signal
import sys
import time
from pathlib import Path

from app.sandbox_data import handler
from app.services.data_remote_protocol import (
    HEARTBEAT_SECONDS,
    MAX_REQUEST_BYTES,
    PROTOCOL_VERSION,
    Request,
    Response,
    valid_request_id,
)

try:
    import fcntl
except ImportError:  # Windows: a sandbox is Linux, so this only matters for a developer's machine
    fcntl = None  # type: ignore[assignment]

POLL_SECONDS = 0.05
PARTIAL_WRITE_GRACE_SECONDS = 3.0
JANITOR_SECONDS = 60.0
STALE_FILE_SECONDS = 3600.0
SHUTDOWN_GRACE_SECONDS = 5.0
MAX_PENDING = 256
SCAN_BATCH = 64
QUEUE_BYPASS_OPS = frozenset({"ping", "cancel"})


class AlreadyRunning(RuntimeError):
    """Another daemon holds this mailbox."""


def _atomic_write(path: Path, text: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def parse_request(text: str, request_id: str) -> Request:
    """Parse and validate a request file. Accepts the protocol's ops plus the handler's extras."""
    data = json.loads(text)
    if not isinstance(data, dict) or data.get("v") != PROTOCOL_VERSION:
        raise ValueError(f"unsupported protocol version (this helper speaks {PROTOCOL_VERSION})")
    if data.get("id") != request_id:
        raise ValueError("the request id does not match its file name")
    op = data.get("op")
    if op not in handler.ALL_OPS:
        raise ValueError(f"unknown operation {op!r}")
    args = data.get("args")
    try:
        agent_id = int(data["agent_id"])
        timeout_ms = max(1000, min(int(data.get("timeout_ms") or 60_000), 600_000))
    except (KeyError, TypeError, ValueError):
        raise ValueError("agent_id and timeout_ms must be whole numbers") from None
    return Request(id=request_id, op=op, agent_id=agent_id, args=args if isinstance(args, dict) else {}, timeout_ms=timeout_ms)


class Daemon:
    def __init__(
        self,
        mailbox: Path | str,
        agents_dir: Path | str,
        *,
        version: str = handler.VERSION,
        workers: int = 8,
        allow_external: bool = True,
        max_request_bytes: int = MAX_REQUEST_BYTES,
    ) -> None:
        self.mailbox = Path(mailbox)
        self.agents_dir = Path(agents_dir)
        if self.agents_dir.name != "agents":
            raise ValueError("the agents folder must be named 'agents': data_paths keeps each agent at <home>/agents/<id>")
        self.home = self.agents_dir.parent
        self.version = version
        self.workers = max(1, workers)
        self.allow_external = allow_external
        self.max_request_bytes = max_request_bytes
        self.req_dir = self.mailbox / "req"
        self.res_dir = self.mailbox / "res"
        self.daemon_file = self.mailbox / "daemon.json"
        self.started_at = time.time()
        self._stop: asyncio.Event | None = None  # created on the running loop in run()
        self._lock_fd: int | None = None
        self._tasks: set[asyncio.Task] = set()
        self._slots: asyncio.Semaphore | None = None
        self._queued: set[str] = set()  # claimed, waiting for a worker slot
        self._cancelled: set[str] = set()  # queued requests a `cancel` reached before they started

    # --- lifecycle ---------------------------------------------------------------------------------------------------

    def stop(self) -> None:
        if self._stop is not None:
            self._stop.set()

    def _acquire_lock(self) -> None:
        self.mailbox.mkdir(parents=True, exist_ok=True)
        if fcntl is None:
            return
        fd = os.open(self.mailbox / "daemon.lock", os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            raise AlreadyRunning(f"another data helper holds {self.mailbox}") from None
        self._lock_fd = fd

    def _release_lock(self) -> None:
        if self._lock_fd is not None:
            try:
                os.close(self._lock_fd)  # closing the descriptor drops the flock
            finally:
                self._lock_fd = None

    def _heartbeat_once(self) -> None:
        _atomic_write(
            self.daemon_file,
            json.dumps({"pid": os.getpid(), "version": self.version, "started_at": self.started_at}),
        )

    def _remove_heartbeat(self) -> None:
        try:
            current = json.loads(self.daemon_file.read_text(encoding="utf-8"))
            if current.get("pid") == os.getpid():
                self.daemon_file.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass

    async def run(self) -> None:
        self._stop = asyncio.Event()
        self._slots = asyncio.Semaphore(self.workers)
        self._acquire_lock()
        try:
            self.req_dir.mkdir(parents=True, exist_ok=True)
            self.res_dir.mkdir(parents=True, exist_ok=True)
            handler.configure(self.home, allow_external=self.allow_external)
            self._answer_leftovers()
            self._install_signals()
            self._heartbeat_once()
            background = [asyncio.create_task(self._heartbeat_loop()), asyncio.create_task(self._janitor_loop())]
            try:
                while not self._stop.is_set():
                    self._scan()
                    try:
                        await asyncio.wait_for(self._stop.wait(), timeout=POLL_SECONDS)
                    except asyncio.TimeoutError:
                        pass
            finally:
                for task in background:
                    task.cancel()
                await asyncio.gather(*background, return_exceptions=True)
                await self._drain()
                await handler.reset_async()
                self._remove_heartbeat()
        finally:
            self._release_lock()

    def _install_signals(self) -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, self.stop)
            except (NotImplementedError, RuntimeError, ValueError):
                pass  # not the main thread (tests) or not supported: stop() is the way out

    async def _drain(self) -> None:
        pending = [t for t in self._tasks if not t.done()]
        if not pending:
            return
        _, still = await asyncio.wait(pending, timeout=SHUTDOWN_GRACE_SECONDS)
        for task in still:
            task.cancel()
        if still:
            await asyncio.gather(*still, return_exceptions=True)

    async def _heartbeat_loop(self) -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_SECONDS)
            try:
                self._heartbeat_once()
            except OSError as exc:
                print(f"heartbeat failed: {exc}", file=sys.stderr, flush=True)

    async def _janitor_loop(self) -> None:
        while True:
            await asyncio.sleep(JANITOR_SECONDS)
            self.sweep()

    def sweep(self, older_than: float = STALE_FILE_SECONDS) -> int:
        """Remove request and response files nobody collected. Returns how many."""
        cutoff, removed = time.time() - older_than, 0
        for folder in (self.req_dir, self.res_dir):
            for path in folder.iterdir():
                try:
                    if path.stat().st_mtime < cutoff:
                        path.unlink()
                        removed += 1
                except OSError:
                    continue
        return removed

    # --- requests ----------------------------------------------------------------------------------------------------

    def _answer_leftovers(self) -> None:
        """A request a previous daemon had claimed will never be answered by it: say so, so no one waits for ever."""
        for path in self.req_dir.glob("*.working"):
            rid = path.name.removesuffix(".working")
            if valid_request_id(rid) and not (self.res_dir / f"{rid}.json").exists():
                self._respond(rid, _failure(rid, "engine_unavailable", "The data helper restarted while this ran.", retryable=True))
            path.unlink(missing_ok=True)

    def _respond(self, request_id: str, response: Response) -> None:
        _atomic_write(self.res_dir / f"{request_id}.json", response.to_json())

    def _scan(self) -> None:
        if len(self._tasks) >= MAX_PENDING:
            return
        try:
            entries = sorted(self.req_dir.glob("*.json"), key=lambda p: p.stat().st_mtime)
        except OSError:
            return
        for path in entries[:SCAN_BATCH]:
            self._take(path)

    def _take(self, path: Path) -> None:
        rid = path.stem
        if not valid_request_id(rid):
            path.unlink(missing_ok=True)
            return
        try:
            stat = path.stat()
            if stat.st_size > self.max_request_bytes:
                self._reject(path, rid, "invalid_input", f"The request is larger than {self.max_request_bytes} bytes.")
                return
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        except (OSError, UnicodeDecodeError) as exc:
            self._reject(path, rid, "invalid_input", f"The request could not be read: {exc}")
            return
        try:
            request = parse_request(text, rid)
        except json.JSONDecodeError as exc:
            if time.time() - stat.st_mtime < PARTIAL_WRITE_GRACE_SECONDS:
                return  # still being written; look again on the next scan
            self._reject(path, rid, "invalid_input", f"The request is not valid JSON: {exc}")
            return
        except ValueError as exc:
            self._reject(path, rid, "invalid_input", str(exc))
            return
        claimed = path.with_suffix(".working")
        try:
            os.rename(path, claimed)
        except OSError:
            return
        task = asyncio.create_task(self._process(request, claimed))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _reject(self, path: Path, rid: str, code: str, message: str) -> None:
        self._respond(rid, _failure(rid, code, message))
        path.unlink(missing_ok=True)

    async def _process(self, request: Request, claimed: Path) -> None:
        try:
            if request.op == "cancel" and request.args.get("request_id") in self._queued:
                # Not started yet, so the handler has nothing to interrupt: just keep it from starting.
                self._cancelled.add(request.args["request_id"])
                response = Response(id=request.id, ok=True, result={"cancelled": ["queued"]})
            elif request.op in QUEUE_BYPASS_OPS or self._slots is None:
                response = await handler.handle_async(request, self.home)
            else:
                self._queued.add(request.id)
                try:
                    async with self._slots:
                        self._queued.discard(request.id)
                        if request.id in self._cancelled:
                            self._cancelled.discard(request.id)
                            response = _failure(request.id, "cancelled", "The statement was cancelled.")
                        else:
                            response = await handler.handle_async(request, self.home)
                finally:
                    self._queued.discard(request.id)
        except asyncio.CancelledError:
            self._respond(request.id, _failure(request.id, "cancelled", "The data helper is shutting down.", retryable=True))
            raise
        except Exception as exc:  # noqa: BLE001  (handle_async does not raise; this is the last line of defence)
            response = _failure(request.id, "engine_unavailable", f"The data helper failed: {exc}")
        finally:
            claimed.unlink(missing_ok=True)
        self._respond(request.id, response)


def _failure(request_id: str, code: str, message: str, *, retryable: bool | None = None) -> Response:
    error: dict = {"code": code, "message": message}
    if retryable is not None:
        error["retryable"] = retryable
    return Response(id=request_id, ok=False, error=error)
