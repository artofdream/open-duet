"""Agent Data workspace router: DuckDB tables, paginated queries, charts, stats, imports, and exports."""

import asyncio
import json
import os
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse

from app.schemas.data import (
    DataCancelRequest,
    DataCardPatchRequest,
    DataExportRequest,
    DataPageRequest,
    DataRunRequest,
)
from app.services import agent_store as store
from app.core.config import settings
from app.services import data_remote, data_tools
from app.services.data_engine import data_engine
from app.services.data_sheet import data_sheets
from app.services.data_types import DataFailure, error_status
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime, runtime as default_runtime

def _hosted() -> bool:
    return bool(settings.HOST_EXECUTION_DISABLED or settings.HOSTED_SANDBOX)


def _remote() -> bool:
    """Hosted with HOSTED_DATA_VIA_BOAT: every call goes to the data helper in the account's own sandbox."""
    return _hosted() and bool(settings.HOSTED_DATA_VIA_BOAT)


def _not_hosted() -> None:
    """A hosted server runs engines in the account's own sandbox (the Boat executor). The Data workspace would
    otherwise put every account's DuckDB files on the shared control plane's disk, outside that isolation, so it is
    refused unless HOSTED_DATA_VIA_BOAT sends it into the sandbox."""
    if _hosted() and not settings.HOSTED_DATA_VIA_BOAT:
        raise HTTPException(
            status_code=403,
            detail={"error_code": "hosted_no_data", "message": "The Data workspace is not available on a hosted server yet."},
        )


router = APIRouter(
    prefix="/agents",
    tags=["Agent data"],
    dependencies=[Depends(require_local_access), Depends(_not_hosted)],
)

_NO_STORE = {"Cache-Control": "no-store"}
_MAX_UPLOAD_BYTES = 100 * 1024 * 1024
_MAX_JSON_IMPORT_BYTES = 32 * 1024 * 1024


def _too_large() -> HTTPException:
    return HTTPException(status_code=413, detail="The import is larger than the allowed size.")


def _check_declared_size(request: Request, limit: int) -> None:
    """Refuse an oversize body before it is read or spooled. Browsers always declare it on a form post."""
    declared = request.headers.get("content-length")
    if declared is None:
        raise HTTPException(status_code=411, detail="Content-Length is required for imports.")
    try:
        size = int(declared)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid Content-Length.") from None
    if size > limit:
        raise _too_large()


async def _read_json_capped(request: Request, limit: int):
    """Read a JSON body in chunks and stop at `limit`, so the whole payload is never held in memory."""
    _check_declared_size(request, limit)
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            raise _too_large()
        chunks.append(chunk)
    return json.loads(b"".join(chunks) or b"null")


def get_runtime() -> ThreadRuntime:
    return default_runtime


def _remote_db(agent: store.Agent) -> data_remote.RemoteAgentDatabase:
    return data_remote.get_client().for_agent(agent.id)


_MEDIA = {
    "csv": "text/csv; charset=utf-8",
    "parquet": "application/vnd.apache.parquet",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "png": "image/png",
    "svg": "image/svg+xml",
}


async def _agent_or_404(rt: ThreadRuntime, agent_id: int) -> store.Agent:
    async with rt.session() as db:
        agent = await store.get_agent(db, agent_id)
    if agent is None or agent.owner_id != rt.owner_id:
        raise HTTPException(status_code=404, detail="Agent not found")
    return agent


def _raise_data_error(exc: DataFailure) -> HTTPException:
    return HTTPException(
        status_code=error_status(exc.code),
        detail={"error": exc.to_dict(), "error_code": exc.code, "message": exc.message},
        headers=_NO_STORE,
    )


def _ensure_engine() -> None:
    err = data_engine.unavailable()
    if err is not None:
        raise _raise_data_error(DataFailure(code="engine_unavailable", message=err))


def _make_context(agent: store.Agent) -> data_tools.DataContext:
    return data_tools.DataContext(
        agent_id=agent.id,
        database=data_engine.for_agent(agent.id),
        sheet=data_sheets.for_agent(agent.id),
        cwd=agent.workspace_path,
        connection="panel",
        by="person",
    )


@router.get("/{agent_id}/data")
async def get_agent_data_sheet(agent_id: int, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Return the agent's Data sheet (cards + sources) and live DuckDB table catalog."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return {"agent_id": agent.id, **await _remote_db(agent).sheet()}
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    try:
        db = data_engine.for_agent(agent.id)
        sheet = data_sheets.for_agent(agent.id)
        return {"agent_id": agent.id, "sheet": sheet.sheet(), "tables": await db.list_tables()}
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.post("/{agent_id}/data/import")
async def import_agent_data(agent_id: int, request: Request, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Import multipart uploaded file(s) (CSV/TSV/Parquet/JSON/XLSX/SQLite) or legacy JSON CSV payload."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        return await _remote_import(agent, request)
    _ensure_engine()
    ctx = _make_context(agent)
    content_type = (request.headers.get("content-type") or "").lower()

    if "application/json" in content_type:
        try:
            body = await _read_json_capped(request, _MAX_JSON_IMPORT_BYTES)
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _raise_data_error(DataFailure(code="invalid_input", message=f"Invalid JSON: {exc}")) from None
        csv_text = body.get("csv_content") if isinstance(body, dict) else None
        tbl_name = body.get("table_name") if isinstance(body, dict) else None
        if not isinstance(csv_text, str) or not isinstance(tbl_name, str):
            raise _raise_data_error(DataFailure(code="invalid_input", message="Expected table_name and csv_content."))
        fd, tmp_name = tempfile.mkstemp(suffix=".csv", prefix="suparagent-import-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
                handle.write(csv_text)
            res = await data_tools.load_data(ctx, {"source": tmp_name, "name": tbl_name, "kind": "csv", "replace": True})
            return {"agent_id": agent.id, **res}
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
        finally:
            Path(tmp_name).unlink(missing_ok=True)

    # Multipart bodies are spooled by request.form() before any check below runs, so cap by declared size first.
    _check_declared_size(request, _MAX_UPLOAD_BYTES + 1024 * 1024)
    form = await request.form()
    upload = form.get("file")
    if upload is None or not hasattr(upload, "read"):
        raise _raise_data_error(DataFailure(code="invalid_input", message="A file upload is required."))

    filename = Path(getattr(upload, "filename", None) or "upload.csv").name
    suffix = Path(filename).suffix or ".csv"
    stem = Path(filename).stem or "table"
    name = form.get("name")
    sheet_name = form.get("sheet")
    replace_raw = form.get("replace")
    replace = str(replace_raw).lower() != "false" if replace_raw is not None else True

    fd, tmp_name = tempfile.mkstemp(suffix=suffix, prefix="suparagent-import-")
    try:
        total = 0
        with os.fdopen(fd, "wb") as handle:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > _MAX_UPLOAD_BYTES:
                    raise DataFailure(code="invalid_input", message="Uploaded file exceeds 100 MB limit.")
                handle.write(chunk)
        args = {"source": tmp_name, "name": str(name) if name else stem, "replace": replace}
        if sheet_name:
            args["sheet"] = str(sheet_name)
        res = await data_tools.load_data(ctx, args)
        return {"agent_id": agent.id, "sheet": ctx.sheet.sheet(), "tables": await ctx.database.list_tables(), **res}
    except DataFailure as exc:
        raise _raise_data_error(exc) from None
    finally:
        Path(tmp_name).unlink(missing_ok=True)


@router.post("/{agent_id}/data/page")
async def page_agent_data(agent_id: int, body: DataPageRequest, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Return a sorted/filtered 1024-row page of a loaded table or materialised card result."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if not _remote():
        _ensure_engine()
    if bool(body.table) == bool(body.cardId):
        raise _raise_data_error(DataFailure(code="invalid_input", message="Give exactly one of table or cardId."))
    if _remote():
        try:
            return await _remote_db(agent).page(
                table=body.table,
                card_id=body.cardId,
                offset=body.offset,
                limit=body.limit,
                sort=body.sort.model_dump() if body.sort else None,
                filter_text=body.filter,
                filter_column=body.filterColumn,
            )
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    try:
        db = data_engine.for_agent(agent.id)
        sheet = data_sheets.for_agent(agent.id)
        if body.cardId:
            card = sheet.card(body.cardId)
            if card is None:
                raise DataFailure(code="card_not_found", message=f"No card {body.cardId} on the sheet.")
            if not card.get("result"):
                err = card.get("error", {}).get("message") if isinstance(card.get("error"), dict) else None
                raise DataFailure(code="invalid_input", message=f"{card['id']} has no result to page" + (f": {err}" if err else "."))
            target = data_tools.result_relation(card["result"])
        else:
            target = await db.resolve_table(body.table or "")

        return await db.page(
            target,
            offset=body.offset,
            limit=body.limit,
            sort=body.sort.model_dump() if body.sort else None,
            filter_text=body.filter,
            filter_column=body.filterColumn,
        )
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.post("/{agent_id}/data/run")
async def run_agent_data_sql(agent_id: int, body: DataRunRequest, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Execute one SQL statement from the Data panel and create or update a card."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return await _remote_db(agent).run_card(
                {
                    "cardId": body.cardId,
                    "title": body.title,
                    "sql": body.sql,
                    "chart": body.chart.model_dump(exclude_none=True) if body.chart else None,
                    "vegaLite": body.vegaLite,
                    "live": body.live,
                }
            )
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    ctx = _make_context(agent)
    try:
        existing = ctx.sheet.card(body.cardId) if body.cardId else None
        chart = body.chart.model_dump(exclude_none=True) if body.chart else (None if body.vegaLite else (existing.get("chart") if existing else None))
        vega_lite = body.vegaLite if body.vegaLite is not None else (None if chart else (existing.get("vegaLite") if existing else None))
        result = await data_tools.show_card(
            ctx,
            {
                "id": body.cardId,
                "title": body.title,
                "sql": body.sql,
                "kind": "chart" if (chart or vega_lite) else "table",
                "chart": chart,
                "vegaLite": vega_lite,
                "live": body.live,
            },
        )
        return {"card": ctx.sheet.card(result["id"]), "sheet": ctx.sheet.sheet(), "result": result}
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.post("/{agent_id}/data/cancel")
async def cancel_agent_data_run(agent_id: int, body: DataCancelRequest, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Cancel an in-flight card run."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return await _remote_db(agent).cancel(body.cardId)
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    sheet = data_sheets.for_agent(agent.id)
    card = sheet.card(body.cardId)
    if card is None:
        raise _raise_data_error(DataFailure(code="card_not_found", message=f"No card {body.cardId} on the sheet."))
    data_tools.cancel_card_run(agent.id, body.cardId)
    if card.get("status") == "running":
        data_engine.for_agent(agent.id).interrupt("panel")
        card = sheet.update_card(card["id"], {"status": "failed", "error": {"code": "cancelled", "message": "Cancelled from the Data tab."}})
    return {"card": card, "sheet": sheet.sheet()}


@router.patch("/{agent_id}/data/cards/{card_id}")
async def patch_agent_data_card(agent_id: int, card_id: str, body: DataCardPatchRequest, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Update a card's title or pinned state."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return await _remote_db(agent).patch_card(card_id, body.model_dump(exclude_none=True))
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    sheet = data_sheets.for_agent(agent.id)
    try:
        updated = sheet.update_card(card_id, body.model_dump(exclude_none=True))
        return {"card": updated, "sheet": sheet.sheet()}
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.delete("/{agent_id}/data/cards/{card_id}")
async def delete_agent_data_card(agent_id: int, card_id: str, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Delete a card and drop its materialised result table."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return await _remote_db(agent).delete_card(card_id)
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    sheet = data_sheets.for_agent(agent.id)
    if sheet.card(card_id) is None:
        raise _raise_data_error(DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet."))
    data_tools.cancel_card_run(agent.id, card_id)
    await sheet.remove_card(card_id)
    return {"ok": True, "sheet": sheet.sheet()}


@router.get("/{agent_id}/data/cards/{card_id}/image")
async def get_agent_data_card_image(
    agent_id: int,
    card_id: str,
    format: str = Query(default="png"),
    theme: str = Query(default="light"),
    width: int | None = Query(default=None, ge=100, le=4000),
    scale: float | None = Query(default=None, ge=1.0, le=4.0),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Render a chart card as SVG or PNG."""
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        fmt = "svg" if format == "svg" else "png"
        try:
            image = await _remote_db(agent).card_image(
                card_id, format=fmt, theme="dark" if theme == "dark" else "light", width=width, scale=scale
            )
            return Response(content=data_remote.decode_content(image), media_type=_MEDIA[fmt], headers=_NO_STORE)
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    ctx = _make_context(agent)
    card = ctx.sheet.card(card_id)
    if card is None:
        raise _raise_data_error(DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet."))
    fmt = "svg" if format == "svg" else "png"
    thm = "dark" if theme == "dark" else "light"
    try:
        rendered = await data_tools.render_card(ctx, card, fmt, theme=thm, width=width, scale=scale)
        if fmt == "svg":
            return Response(content=str(rendered), media_type="image/svg+xml", headers=_NO_STORE)
        return Response(content=bytes(rendered), media_type="image/png", headers=_NO_STORE)
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.get("/{agent_id}/data/tables/{table_name}/stats")
async def get_agent_table_stats(agent_id: int, table_name: str, response: Response, rt: ThreadRuntime = Depends(get_runtime)):
    """Profile columns of a loaded table (null %, distinct estimate, min/max, samples)."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return await _remote_db(agent).stats(table_name)
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    try:
        return await data_engine.for_agent(agent.id).stats(table_name)
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.get("/{agent_id}/data/tables/{table_name}/histogram")
async def get_agent_table_histogram(
    agent_id: int,
    table_name: str,
    response: Response,
    column: str = Query(..., min_length=1),
    bins: int = Query(default=20, ge=2, le=200),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Compute binned counts or top categories for a column."""
    response.headers.update(_NO_STORE)
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        try:
            return await _remote_db(agent).histogram(table_name, column, bins=bins)
        except DataFailure as exc:
            raise _raise_data_error(exc) from None
    _ensure_engine()
    try:
        return await data_engine.for_agent(agent.id).histogram(table_name, column, bins=bins)
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


@router.post("/{agent_id}/data/export")
async def export_agent_data(
    agent_id: int,
    body: DataExportRequest,
    download: bool = Query(default=False),
    theme: str = Query(default="light"),
    rt: ThreadRuntime = Depends(get_runtime),
):
    """Export a table or card result as CSV, Parquet, XLSX, PNG, or SVG."""
    agent = await _agent_or_404(rt, agent_id)
    if _remote():
        return await _remote_export(agent, body, download, theme)
    _ensure_engine()
    ctx = _make_context(agent)
    try:
        out = await data_tools.export_data(
            ctx,
            {"id": body.cardId, "table": body.table, "format": body.format, "theme": "dark" if theme == "dark" else "light"},
        )
        if not download:
            return out
        file_path = Path(out["path"])
        media = {
            "csv": "text/csv; charset=utf-8",
            "parquet": "application/vnd.apache.parquet",
            "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "png": "image/png",
            "svg": "image/svg+xml",
        }.get(body.format, "application/octet-stream")
        return FileResponse(path=str(file_path), filename=file_path.name, media_type=media, headers=_NO_STORE)
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


# --- hosted: the Data workspace in the account's own sandbox (HOSTED_DATA_VIA_BOAT) ---------------------------------


async def _remote_import(agent: store.Agent, request: Request):
    """The two import bodies of `import_agent_data`, sent to the box instead of read into a local temp file."""
    client = data_remote.get_client()
    content_type = (request.headers.get("content-type") or "").lower()
    try:
        if "application/json" in content_type:
            try:
                body = await _read_json_capped(request, _MAX_JSON_IMPORT_BYTES)
            except HTTPException:
                raise
            except Exception as exc:  # noqa: BLE001
                raise DataFailure(code="invalid_input", message=f"Invalid JSON: {exc}") from None
            csv_text = body.get("csv_content") if isinstance(body, dict) else None
            tbl_name = body.get("table_name") if isinstance(body, dict) else None
            if not isinstance(csv_text, str) or not isinstance(tbl_name, str):
                raise DataFailure(code="invalid_input", message="Expected table_name and csv_content.")
            res = await client.upload_text(agent.id, csv_text, filename=f"{tbl_name}.csv", name=tbl_name, replace=True)
            return {"agent_id": agent.id, **res}

        _check_declared_size(request, _MAX_UPLOAD_BYTES + 1024 * 1024)
        form = await request.form()
        upload = form.get("file")
        if upload is None or not hasattr(upload, "read"):
            raise DataFailure(code="invalid_input", message="A file upload is required.")
        filename = Path(getattr(upload, "filename", None) or "upload.csv").name
        name = form.get("name")
        sheet_name = form.get("sheet")
        replace_raw = form.get("replace")
        replace = str(replace_raw).lower() != "false" if replace_raw is not None else True

        async def chunks():
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    return
                yield chunk

        res = await client.upload(
            agent.id,
            chunks(),
            filename=filename,
            name=str(name) if name else (Path(filename).stem or "table"),
            replace=replace,
            sheet=str(sheet_name) if sheet_name else None,
            limit=_MAX_UPLOAD_BYTES,
        )
        return {"agent_id": agent.id, **res}
    except DataFailure as exc:
        raise _raise_data_error(exc) from None


async def _remote_export(agent: store.Agent, body: DataExportRequest, download: bool, theme: str):
    try:
        out = await _remote_db(agent).export(
            {"cardId": body.cardId, "table": body.table, "format": body.format, "theme": "dark" if theme == "dark" else "light"}
        )
    except DataFailure as exc:
        raise _raise_data_error(exc) from None
    if not download:
        return {key: value for key, value in out.items() if key != "content_b64"}
    filename = os.path.basename(str(out.get("filename") or f"export.{body.format}")) or f"export.{body.format}"
    media = _MEDIA.get(body.format, "application/octet-stream")
    headers = {**_NO_STORE, "Content-Disposition": f'attachment; filename="{filename}"'}
    return Response(content=data_remote.decode_content(out), media_type=media, headers=headers)
