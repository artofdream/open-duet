"""Check-backs: the person's side of an agent's check_back tool (BL-181).

POST /check-backs/{id}/cancel   cancel a check-back that is still waiting (the Cancel button on its chat card)

Errors carry `{"detail": {"error_code": "...", "message": "..."}}`."""
from fastapi import APIRouter, Depends, HTTPException, Request

from app.auth.middleware import principal_of
from app.auth.policy import has_permission
from app.db.models.check_back import CheckBack
from app.routers.threads import get_runtime
from app.services import check_backs
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(prefix="/check-backs", tags=["Check-backs"], dependencies=[Depends(require_local_access)])


def _error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status_code, detail={"error_code": code, "message": message})


@router.post("/{check_back_id}/cancel")
async def cancel_check_back(check_back_id: str, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    if not has_permission(principal_of(request.scope), "chat"):
        raise _error(403, "forbidden", "You do not have access to check-backs.")
    async with rt.session() as db:
        row = await db.get(CheckBack, check_back_id)
    if row is None or row.owner_id != rt.owner_id:
        raise _error(404, "not_found", "No such check-back.")
    if row.status != "pending":
        raise _error(409, "not_waiting", f"This check-back is already {row.status}.")
    done = await check_backs.cancel(rt, check_back_id, "Cancelled by you.")
    if done is None:
        raise _error(409, "not_waiting", "This check-back is no longer waiting.")
    return {"check_back": check_backs.card_data(done)}
