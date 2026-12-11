"""The hosted Data workspace: every call goes to the data helper inside the account's Boat sandbox.

On a hosted server the control plane keeps no DuckDB file and no sheet.json. Each account has one sandbox; the
helper there (app/sandbox_data/, see data_remote_protocol.py) holds every agent's `data.duckdb` and `sheet.json`
and runs the same data tools the local app runs. This module is the control plane's side: it turns a route call
into one protocol request, waits for the reply and re-raises the helper's `DataFailure` unchanged.

Where the sheet lives: in the box, next to the database. The agent's own tool calls (the MCP shim in the box) create
and update cards there, and a sheet.json on the control plane's disk would be keyed by agent id alone, which collides
across accounts. So the control plane stores nothing about a hosted agent's data; the Data tab reads the sheet with
the `sheet` op.

Request args and results per op (the helper implements these; `ctx` below is the box's own DataContext):

    list_tables   {}                                          -> {"agent_id", "sheet": {...}, "tables": [...]}
    sheet         {}                                          -> {"agent_id", "sheet": {...}}
    stats         {"table"}                                   -> AgentDatabase.stats
    histogram     {"table", "column", "bins"}                 -> AgentDatabase.histogram
    page          {"table"|"cardId", "offset", "limit", "sort", "filter", "filterColumn"} -> AgentDatabase.page
    run           {"cardId", "title", "sql", "chart", "vegaLite", "live"}
                                                              -> {"card", "sheet", "result"}  (data_tools.show_card)
    cancel        {"cardId"}                                  -> {"cancelled", "card", "sheet"}
    resolve_table {"table"}                                   -> {"relation"}
    card_patch    {"card_id", "patch": {"title"?, "pinned"?}} -> {"card", "sheet"}
    card_delete   {"card_id"}                                 -> {"ok": true, "sheet"}
    card_image    {"card_id", "format", "theme", "width", "scale"}
                                                              -> {"format": "svg", "svg"} | {"format": "png", "content_b64"}
    export        {"cardId"|"table", "format", "theme", "inline": true}
                                                              -> data_tools.export_data result + {"filename", "content_b64"}
    import_file   {"path" (absolute on the box), "filename", "name", "replace", "sheet", "delete_after": true}
                                                              -> data_tools.load_data result + {"sheet", "tables"}
    delete_agent  {}                                          -> {"ok": true}
    ping          {}                                          -> {"ok": true}

A file to import reaches the box as base64 text parts (the box API writes text),
is decoded there part by part with a shell command, and the import op reads the decoded file.
"""

from __future__ import annotations

import asyncio
import base64
import re
import shlex
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from app.core.logging import get_logger
from app.services import data_remote_protocol as protocol
from app.services.boat_adapter import SandboxUnavailable, current_user
from app.services.data_types import DataFailure

logger = get_logger(__name__)

POLL_START_SECONDS = 0.2
POLL_MAX_SECONDS = 1.5
# The helper enforces timeout_ms on the statement; this is how long past it the reply may take to come back.
REPLY_GRACE_SECONDS = 15.0
UPLOAD_PART_BYTES = 3 * 1024 * 1024
MAX_IMPORT_BYTES = 100 * 1024 * 1024

_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")
_ERROR_KEYS = ("sql", "line", "hint", "retryable", "candidates")


class Boxes:
    """The part of `BoatBoxes` (boat_adapter.py) the Data workspace uses. Declared here only for readers."""

    async def ensure_box(self, user_id: str) -> str: ...
    async def write_file(self, box_id: str, path: str, content: str) -> None: ...
    async def read_file(self, box_id: str, path: str) -> str | None: ...
    async def run(self, box_id: str, command: str, timeout_seconds: int) -> tuple[int, str]: ...


Bootstrap = Callable[[Any, str], Awaitable[Any]]


async def _default_bootstrap(boxes: Any, box_id: str) -> Any:
    # Imported when first needed so this module loads without the sandbox helper bundle.
    from app.services.boat_data_bootstrap import ensure_data_helper

    return await ensure_data_helper(boxes, box_id)


def unavailable(message: str) -> DataFailure:
    return DataFailure(code="engine_unavailable", message=message, retryable=True)


def failure_from_error(error: dict[str, Any] | None) -> DataFailure:
    """The helper's error dict (`DataFailure.to_dict()`) back into a DataFailure."""
    error = error or {}
    extra = {key: error[key] for key in _ERROR_KEYS if error.get(key) is not None}
    return DataFailure(code=str(error.get("code") or "sql_error"), message=str(error.get("message") or "The data helper failed."), **extra)


def safe_filename(name: str) -> str:
    """A file name safe to place on the box's command line (the reader is chosen by its suffix)."""
    cleaned = _SAFE_NAME.sub("_", name.strip().rsplit("/", 1)[-1].rsplit("\\", 1)[-1]).strip("._") or "upload"
    return cleaned[:120]


class RemoteDataClient:
    """One account's Data workspace in its sandbox. Stateless apart from a cached box id."""

    def __init__(
        self,
        boxes: Any,
        *,
        user: Callable[[], str] = current_user,
        bootstrap: Bootstrap = _default_bootstrap,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
        live_agents: Callable[[], Awaitable[list[int]]] | None = None,
    ) -> None:
        self._boxes = boxes
        self._live_agents = live_agents if live_agents is not None else _account_agent_ids
        self._reconciled: set[str] = set()
        self._user = user
        self._bootstrap = bootstrap
        self._sleep = sleep
        self._clock = clock
        self._box: dict[str, str] = {}
        self._mailbox: dict[str, str] = {}  # the box's absolute mailbox folder, once the bootstrap has reported it

    # --- transport -------------------------------------------------------------------------------------------

    async def _ready_box(self, *, fresh: bool = False) -> str:
        """The account's running sandbox with the helper started. `fresh` re-resolves it (stopped or replaced)."""
        user = self._user()
        if fresh:
            self._box.pop(user, None)
        box = self._box.get(user)
        if box is None:
            try:
                box = await self._boxes.ensure_box(user)
                paths = await self._bootstrap(self._boxes, box)
            except SandboxUnavailable as exc:
                raise unavailable(f"Your sandbox is not available: {exc}") from exc
            self._box[user] = box
            mailbox = getattr(paths, "mailbox", None)
            if isinstance(mailbox, str) and mailbox:
                self._mailbox[user] = mailbox
            await self._reconcile(user, box)
        return box

    async def _reconcile(self, user: str, box: str) -> None:
        """Once per process and account, after the helper is up: tell it which agents still exist so it can trash the
        data of agents deleted while the sandbox was down. Best effort; a failure is retried at the next start."""
        if user in self._reconciled:
            return
        self._reconciled.add(user)  # set first: the request below goes through `_once`, not back through here
        try:
            ids = await self._live_agents()
            request = protocol.Request(id=protocol.new_request_id(), op="retain_agents", agent_id=0,
                                       args={"agent_ids": sorted(set(int(i) for i in ids))}, timeout_ms=60_000)
            response = await self._once(box, request)
            if not response.ok:
                raise RuntimeError(str(response.error))
        except Exception as exc:  # noqa: BLE001
            self._reconciled.discard(user)
            logger.warning("could not reconcile the sandbox's agent data", error=str(exc))

    async def _exec(self, box: str, command: str, timeout_seconds: int = 60) -> tuple[int, str]:
        return await self._boxes.run(box, command, timeout_seconds)

    async def _once(self, box: str, request: protocol.Request) -> protocol.Response:
        req_final = protocol.request_path(request.id)
        req_tmp = f"{req_final}.tmp"
        res_path = protocol.response_path(request.id)
        payload = request.to_json()
        if len(payload.encode("utf-8")) > protocol.MAX_REQUEST_BYTES:
            raise DataFailure(code="invalid_input", message="That request is too large to send to the sandbox.")
        try:
            await self._boxes.write_file(box, req_tmp, payload)
            code, out = await self._exec(box, f"mv -f {shlex.quote(req_tmp)} {shlex.quote(req_final)}", 30)
            if code != 0:
                raise SandboxUnavailable(f"could not queue the request ({out.strip()[:200]})")
            deadline = self._clock() + request.timeout_ms / 1000.0 + REPLY_GRACE_SECONDS
            delay = POLL_START_SECONDS
            while True:
                text = await self._boxes.read_file(box, res_path)
                if text:
                    if len(text) > protocol.MAX_RESPONSE_BYTES * 2:
                        raise DataFailure(code="invalid_input", message="The sandbox's reply was too large.")
                    return protocol.Response.from_json(text)
                if self._clock() >= deadline:
                    raise TimeoutError
                await self._sleep(delay)
                delay = min(POLL_MAX_SECONDS, delay * 1.6)
        finally:
            await self._cleanup(box, req_tmp, req_final, res_path)

    async def _cleanup(self, box: str, *paths: str) -> None:
        try:
            await self._exec(box, "rm -rf " + " ".join(shlex.quote(p) for p in paths), 30)
        except Exception:  # noqa: BLE001  (a leftover file in the mailbox is harmless; the helper prunes old ones)
            logger.warning("could not clean the data mailbox", exc_info=True)

    async def call(self, op: str, agent_id: int, args: dict[str, Any] | None = None, *, timeout_ms: int = 60_000) -> Any:
        """Send one request and return the helper's result, or raise the DataFailure it reported."""
        if op not in protocol.OPS:
            raise ValueError(f"unknown data op {op!r}")
        request = protocol.Request(id=protocol.new_request_id(), op=op, agent_id=int(agent_id), args=args or {}, timeout_ms=timeout_ms)
        response: protocol.Response | None = None
        for attempt in (1, 2):
            box = await self._ready_box(fresh=attempt == 2)
            try:
                response = await self._once(box, request)
                break
            except SandboxUnavailable as exc:
                # The box may have stopped or been replaced since the id was cached: resolve it again once.
                if attempt == 2:
                    raise unavailable(f"Your sandbox is not available: {exc}") from exc
            except TimeoutError:
                await self._restart_helper(box)
                raise DataFailure(
                    code="timeout",
                    message="The data helper in your sandbox did not answer in time.",
                    hint="It was restarted; try again.",
                    retryable=True,
                ) from None
        assert response is not None
        if not response.ok:
            raise failure_from_error(response.error)
        return response.result

    async def _restart_helper(self, box: str) -> None:
        try:
            await self._bootstrap(self._boxes, box)
        except Exception:  # noqa: BLE001
            logger.warning("could not restart the data helper", exc_info=True)
            self._box.clear()

    # --- AgentDatabase-shaped calls (the Data tab) ------------------------------------------------------------

    def for_agent(self, agent_id: int) -> "RemoteAgentDatabase":
        return RemoteAgentDatabase(self, agent_id)

    async def upload(
        self,
        agent_id: int,
        chunks: AsyncIterator[bytes],
        *,
        filename: str,
        name: str | None = None,
        replace: bool = True,
        sheet: str | None = None,
        limit: int = MAX_IMPORT_BYTES,
    ) -> dict[str, Any]:
        """Send a file to the box in base64 parts, decode it there, and run the import op on it."""
        box = await self._ready_box()
        token = protocol.new_request_id()
        safe = safe_filename(filename)
        # Absolute once the bootstrap reported it: the import reads the file by this path, from the helper's own folder.
        folder = f"{self._mailbox.get(self._user()) or protocol.MAILBOX}/uploads/{token}"
        dest = f"{folder}/{safe}"
        try:
            total = index = 0
            buffer = bytearray()

            async def flush() -> None:
                nonlocal index, buffer
                if not buffer:
                    return
                index += 1
                await self._write_part(box, f"{folder}/part.{index:06d}", base64.b64encode(bytes(buffer)).decode("ascii"))
                buffer = bytearray()

            async for chunk in chunks:
                total += len(chunk)
                if total > limit:
                    raise DataFailure(code="invalid_input", message=f"Uploaded file exceeds {limit // (1024 * 1024)} MB limit.")
                buffer.extend(chunk)
                if len(buffer) >= UPLOAD_PART_BYTES:
                    await flush()
            await flush()
            if index == 0:  # an empty file still gets a (zero byte) destination so the reader reports it
                await self._write_part(box, f"{folder}/part.000001", "")
            # Each part is its own base64 text, padded on its own, so decode them one by one (part names sort in order).
            code, out = await self._exec(
                box, f'for f in {shlex.quote(folder)}/part.*; do base64 -d < "$f" || exit 1; done > {shlex.quote(dest)}', 120
            )
            if code != 0:
                raise unavailable(f"Could not unpack the upload in your sandbox ({out.strip()[:200]}).")
            args: dict[str, Any] = {"path": dest, "filename": safe, "replace": replace, "delete_after": True}
            if name:
                args["name"] = name
            if sheet:
                args["sheet"] = sheet
            return await self.call("import_file", agent_id, args, timeout_ms=300_000)
        finally:
            await self._cleanup(box, folder)

    async def _write_part(self, box: str, path: str, content: str) -> None:
        try:
            await self._boxes.write_file(box, path, content)
        except SandboxUnavailable as exc:
            self._box.clear()
            raise unavailable(f"Your sandbox is not available: {exc}") from exc

    async def upload_text(self, agent_id: int, text: str, *, filename: str, name: str | None = None, replace: bool = True) -> dict[str, Any]:
        async def one() -> AsyncIterator[bytes]:
            yield text.encode("utf-8")

        return await self.upload(agent_id, one(), filename=filename, name=name, replace=replace)


class RemoteAgentDatabase:
    """The Data tab's view of one agent's database, with the method names of `AgentDatabase`."""

    def __init__(self, client: RemoteDataClient, agent_id: int) -> None:
        self._client = client
        self.agent_id = int(agent_id)

    async def _call(self, op: str, args: dict[str, Any] | None = None, *, timeout_ms: int = 60_000) -> Any:
        return await self._client.call(op, self.agent_id, args, timeout_ms=timeout_ms)

    async def sheet(self) -> dict[str, Any]:
        """The sheet and the live table list, in one round trip (what GET /data returns, without `agent_id`)."""
        result = await self._call("list_tables")
        return {"sheet": result["sheet"], "tables": result["tables"]}

    async def list_tables(self) -> list[dict[str, Any]]:
        return (await self._call("list_tables"))["tables"]

    async def resolve_table(self, name: str) -> str:
        return (await self._call("resolve_table", {"table": name}))["relation"]

    async def describe(self, target: str) -> dict[str, Any]:
        return await self._call("describe", {"target": target})

    async def stats(self, table: str) -> dict[str, Any]:
        return await self._call("stats", {"table": table})

    async def histogram(self, table: str, column: str, bins: int = 20) -> dict[str, Any]:
        return await self._call("histogram", {"table": table, "column": column, "bins": bins})

    async def page(
        self,
        *,
        table: str | None = None,
        card_id: str | None = None,
        offset: int = 0,
        limit: int = 1024,
        sort: dict[str, Any] | None = None,
        filter_text: str | None = None,
        filter_column: str | None = None,
    ) -> dict[str, Any]:
        args: dict[str, Any] = {"offset": offset, "limit": limit, "sort": sort, "filter": filter_text, "filterColumn": filter_column}
        if card_id:
            args["cardId"] = card_id
        else:
            args["table"] = table
        return await self._call("page", args)

    async def run_card(self, args: dict[str, Any]) -> dict[str, Any]:
        return await self._call("run", args, timeout_ms=120_000)

    async def cancel(self, card_id: str) -> dict[str, Any]:
        result = await self._call("cancel", {"cardId": card_id})
        return {"card": result.get("card"), "sheet": result.get("sheet")}

    async def patch_card(self, card_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        return await self._call("card_patch", {"card_id": card_id, "patch": patch})

    async def delete_card(self, card_id: str) -> dict[str, Any]:
        return await self._call("card_delete", {"card_id": card_id})

    async def card_image(self, card_id: str, *, format: str, theme: str, width: int | None, scale: float | None) -> dict[str, Any]:
        return await self._call("card_image", {"card_id": card_id, "format": format, "theme": theme, "width": width, "scale": scale}, timeout_ms=120_000)

    async def export(self, args: dict[str, Any]) -> dict[str, Any]:
        """An export with its bytes inline (`content_b64`); the helper refuses one too large for a reply."""
        return await self._call("export", {**args, "inline": True}, timeout_ms=180_000)

    async def delete_agent(self) -> None:
        await self._call("delete_agent")


def decode_content(result: dict[str, Any]) -> bytes:
    """The bytes of an export (`content_b64`) or a card image (`content_b64` for png, `svg` text for svg)."""
    if isinstance(result.get("content_b64"), str):
        return base64.b64decode(result["content_b64"])
    if isinstance(result.get("svg"), str):
        return result["svg"].encode("utf-8")
    raise DataFailure(code="engine_unavailable", message="The sandbox sent back no file content.", retryable=True)


async def _account_agent_ids() -> list[int]:
    """Ids of every agent the current account has, archived ones included (their data is kept)."""
    from app.db.session import AsyncSessionLocal
    from app.services import agent_store

    async with AsyncSessionLocal() as db:
        return [a.id for a in await agent_store.list_agents(db, current_user(), include_archived=True)]


_client: RemoteDataClient | None = None


def get_client() -> RemoteDataClient:
    """The process's client over the real sandbox API. Tests replace it with `set_client`."""
    global _client
    if _client is None:
        from app.services.boat_adapter import SdkBoatBoxes

        _client = RemoteDataClient(SdkBoatBoxes())
    return _client


def set_client(client: RemoteDataClient | None) -> None:
    global _client
    _client = client
