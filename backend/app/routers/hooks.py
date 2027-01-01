"""Webhook deliveries for routines: `POST /hooks/{routine_id}`.

Authenticated by the routine's own bearer secret, not by the local access
check, so a sender elsewhere can reach it through the ingress
(app/ingress.py). The secret is checked before the body is read, and the body
is size-limited while it is read.
"""

import hashlib
import json
import re

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from app.core import tenant_jobs
from app.core.config import settings
from app.db import tenant_schema
from app.services import room_webhook
from app.services import routine_service as service
from app.routers.threads import get_runtime
from app.services.workflow_service import WorkflowService

router = APIRouter(tags=["Webhooks"])


def _refuse(status_code: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": message}, headers={"Cache-Control": "no-store"})


def _bearer(request: Request) -> str | None:
    header = request.headers.get("authorization", "")
    scheme, _, value = header.partition(" ")
    if scheme.lower() != "bearer":
        return None
    return value.strip() or None


def _timestamp(request: Request) -> str | None:
    value = request.headers.get("x-webhook-timestamp") or request.headers.get("webhook-timestamp")
    return value.strip() if value else None


async def _read_limited(request: Request, limit: int) -> bytes | None:
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > limit:
        return None
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            return None
    return bytes(body)


@router.post("/hooks/{routine_id}", status_code=202)
@router.post("/hooks/{routine_id}/github", status_code=202)
async def receive(
    routine_id: int, request: Request, scheduler: service.RoutineScheduler = Depends(service.get_scheduler)
):
    return await _deliver(routine_id, request, scheduler)


@router.post("/hooks/t/{tenant_hex}/{routine_id}", status_code=202)
@router.post("/hooks/t/{tenant_hex}/{routine_id}/github", status_code=202)
async def receive_for_account(
    tenant_hex: str, routine_id: int, request: Request,
    scheduler: service.RoutineScheduler = Depends(service.get_scheduler),
):
    """A hosted deployment's webhook: the address names the account (its schema), because this route
    is public and routine ids repeat across accounts. The routine's own secret still decides; a
    malformed or unknown account, a routine that is not there and a wrong secret all answer the
    same 401, and with TENANT_SCHEMAS_ENABLED off the route does not exist."""
    if not settings.TENANT_SCHEMAS_ENABLED:
        return JSONResponse(status_code=404, content={"detail": "Not Found"})
    unknown = _refuse(401, "Unknown webhook or wrong secret")
    if not re.fullmatch(r"[0-9a-f]{32}", tenant_hex):
        return unknown
    tenant = f"u_{tenant_hex}"
    if tenant not in await tenant_jobs.tenants():
        return unknown
    with tenant_schema.use_tenant(tenant):
        return await _deliver(routine_id, request, scheduler)


async def _deliver(routine_id: int, request: Request, scheduler: service.RoutineScheduler):
    secret = _bearer(request)
    hmac_sig = request.headers.get("x-hub-signature-256")
    if not secret and not hmac_sig:
        return _refuse(401, "Unknown webhook or wrong secret")
    if secret is not None:
        async with scheduler.session() as db:
            try:
                await service.authorize_webhook(db, routine_id, secret)
            except service.WebhookRejected as exc:
                return _refuse(exc.status_code, exc.message)
    body = await _read_limited(request, settings.ROUTINE_WEBHOOK_MAX_BYTES)
    if body is None:
        return _refuse(413, f"Body larger than {settings.ROUTINE_WEBHOOK_MAX_BYTES} bytes")
    if secret is None:
        async with scheduler.session() as db:
            try:
                await service.authorize_webhook_hmac(db, routine_id, body, hmac_sig, timestamp=_timestamp(request))
            except service.WebhookRejected as exc:
                return _refuse(exc.status_code, exc.message)
    try:
        payload = body.decode("utf-8")
    except UnicodeDecodeError:
        return _refuse(415, "The body must be UTF-8 text")
    delivery_id = (
        request.headers["idempotency-key"]
        if "idempotency-key" in request.headers
        else (request.headers.get("x-github-delivery") or request.headers.get("webhook-id"))
    )
    event_name = request.headers.get("x-github-event") or request.headers.get("x-event-type")
    if secret is None and delivery_id is None and hmac_sig:
        # No delivery id to dedupe on: an identical signed body replayed within the retry window
        # is treated as the same delivery (the signature itself is the key).
        delivery_id = "sig-" + hashlib.sha256(hmac_sig.strip().lower().encode("utf-8")).hexdigest()
    async with scheduler.session() as db:
        try:
            if secret is not None:
                run = await service.accept_webhook(
                    db, routine_id, secret, payload, request.headers.get("content-type"),
                    delivery_id=delivery_id,
                    event_name=event_name,
                )
            else:
                run = await service.accept_webhook_hmac(
                    db, routine_id, body, hmac_sig, payload, request.headers.get("content-type"),
                    delivery_id=delivery_id,
                    event_name=event_name,
                    timestamp=_timestamp(request),
                )
        except service.WebhookRejected as exc:
            return _refuse(exc.status_code, exc.message)
    if run is None:
        return JSONResponse(status_code=202, content={"accepted": True, "run_id": None}, headers={"Cache-Control": "no-store"})
    # Only the backend that runs routines starts one now; the ingress process
    # (app/ingress.py) just queues, and the backend's next poll starts it.
    if getattr(request.app.state, "routines_run_here", False):
        scheduler.kick()
    return JSONResponse(status_code=202, content={"accepted": True, "run_id": run.id},
                        headers={"Cache-Control": "no-store"})


@router.post("/hooks/room/{room_id}", status_code=201)
async def receive_room_post(
    room_id: int, request: Request, scheduler: service.RoutineScheduler = Depends(service.get_scheduler)
):
    """Post a message into a room. Authenticated by the room's own bearer secret, size-limited,
    and it never starts an agent. Not offered on the account-addressed hosted route."""
    secret = _bearer(request)
    if not secret:
        return _refuse(401, "Unknown webhook or wrong secret")
    body = await _read_limited(request, settings.ROUTINE_WEBHOOK_MAX_BYTES)
    if body is None:
        return _refuse(413, f"Body larger than {settings.ROUTINE_WEBHOOK_MAX_BYTES} bytes")
    try:
        payload = body.decode("utf-8")
    except UnicodeDecodeError:
        return _refuse(415, "The body must be UTF-8 text")
    async with scheduler.session() as db:
        try:
            seq, thread_id, created = await room_webhook.accept(
                db, room_id, secret, payload, request.headers.get("content-type"),
                delivery_id=request.headers.get("idempotency-key"),
            )
        except room_webhook.RoomWebhookRejected as exc:
            return _refuse(exc.status_code, exc.message)
    if created:
        # Only the backend that holds the live runtime can wake open room views.
        if getattr(request.app.state, "routines_run_here", False):
            from app.routers.threads import default_runtime

            default_runtime.hub.notify(thread_id)
    return JSONResponse(status_code=201 if created else 200, content={"seq": seq, "duplicate": not created},
                        headers={"Cache-Control": "no-store"})


@router.post("/hooks/workflows/{workflow_id}", status_code=202)
async def receive_workflow_webhook(workflow_id: int, request: Request, rt=Depends(get_runtime)):
    if settings.TENANT_SCHEMAS_ENABLED:
        return JSONResponse(status_code=404, content={"detail": "Not Found"}, headers={"Cache-Control": "no-store"})
    return await _deliver_workflow_webhook(workflow_id, request, rt)


@router.post("/hooks/t/{tenant_hex}/workflows/{workflow_id}", status_code=202)
async def receive_workflow_webhook_for_account(
    tenant_hex: str, workflow_id: int, request: Request, rt=Depends(get_runtime)
):
    """Account-scoped webhook route for hosted deployments with tenant schemas."""
    unknown = _refuse(401, "Unknown webhook or wrong secret")
    if not settings.TENANT_SCHEMAS_ENABLED or not re.fullmatch(r"[0-9a-f]{32}", tenant_hex):
        return unknown
    tenant = f"u_{tenant_hex}"
    if tenant not in await tenant_jobs.tenants():
        return unknown
    with tenant_schema.use_tenant(tenant):
        return await _deliver_workflow_webhook(workflow_id, request, rt)


async def _deliver_workflow_webhook(workflow_id: int, request: Request, rt):
    """Start a workflow only after its one-time-issued bearer secret is verified."""
    secret = _bearer(request) or request.headers.get("x-workflow-secret")
    if not secret:
        return _refuse(401, "Unknown webhook or wrong secret")
    async with rt.session() as db:
        if not await WorkflowService.verify_webhook_secret(db, workflow_id, secret):
            return _refuse(401, "Unknown webhook or wrong secret")

    body = await _read_limited(request, settings.ROUTINE_WEBHOOK_MAX_BYTES)
    if body is None:
        return _refuse(413, f"Body larger than {settings.ROUTINE_WEBHOOK_MAX_BYTES} bytes")
    try:
        payload = json.loads(body.decode("utf-8")) if body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        return _refuse(400, "The body must be a UTF-8 JSON object")
    if not isinstance(payload, dict):
        return _refuse(400, "The body must be a JSON object")

    async with rt.session() as db:
        try:
            run, duplicate = await WorkflowService.accept_webhook(
                db,
                workflow_id,
                secret,
                payload,
                delivery_id=request.headers.get("idempotency-key") or request.headers.get("webhook-id"),
                rt=rt,
            )
        except PermissionError:
            return _refuse(401, "Unknown webhook or wrong secret")
        except ValueError as exc:
            return _refuse(400, str(exc))
        except RuntimeError as exc:
            return _refuse(409, str(exc))
    return JSONResponse(
        status_code=202,
        content={"accepted": True, "run_id": run.id, "duplicate": duplicate},
        headers={"Cache-Control": "no-store"},
    )
