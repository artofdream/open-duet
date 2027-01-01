"""The desktop window's switch for phone access (app/desktop/phone_access.py)."""

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict

from app.auth.middleware import principal_of

router = APIRouter(prefix="/phone-access", tags=["phone-access"])


def _manager(request: Request):
    principal = principal_of(request.scope)
    manager = getattr(request.app.state, "phone_access", None)
    # The app window only: a paired device or a server install has nothing to switch.
    if manager is None or principal is None or principal.kind != "desktop":
        raise HTTPException(status_code=404, detail={"error_code": "not_found", "message": "Not available here."})
    return manager


class PhoneAccessState(BaseModel):
    enabled: bool
    keep_awake: bool
    remote: bool
    relay: bool
    url: str | None
    error: str | None
    remote_url: str | None
    remote_error: str | None
    relay_url: str | None
    relay_error: str | None


class PhoneAccessBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool | None = None
    keep_awake: bool | None = None
    remote: bool | None = None
    relay: bool | None = None


@router.get("", response_model=PhoneAccessState)
async def read_phone_access(manager=Depends(_manager)):
    await manager.sync()
    return manager.state()


@router.put("", response_model=PhoneAccessState)
async def write_phone_access(body: PhoneAccessBody, manager=Depends(_manager)):
    await manager.update(**body.model_dump(exclude_none=True))
    return manager.state()
