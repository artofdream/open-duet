"""A paired phone turns its push alerts on or off (chat scope). Only a paired
device can: the registration is tied to its session and ends with it."""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.policy import Principal
from app.auth.routes import current_principal
from app.db.session import get_db
from app.services import push_alerts

router = APIRouter(prefix="/push", tags=["Push alerts"])


class Registration(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(max_length=200, pattern=r"^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$")


def device_session(principal: Principal = Depends(current_principal)) -> int:
    if principal.kind != "device" or principal.session_id is None:
        raise HTTPException(status_code=409, detail={
            "code": "not_a_paired_device", "message": "Only a paired phone can have push alerts."})
    return principal.session_id


@router.get("/device")
async def read(session_id: int = Depends(device_session), db: AsyncSession = Depends(get_db)):
    return {"enabled": await push_alerts.is_registered(db, session_id)}


@router.put("/device", status_code=204)
async def register(payload: Registration, session_id: int = Depends(device_session),
                   db: AsyncSession = Depends(get_db)):
    await push_alerts.register(db, session_id, payload.token)


@router.delete("/device", status_code=204)
async def unregister(session_id: int = Depends(device_session), db: AsyncSession = Depends(get_db)):
    await push_alerts.unregister(db, session_id)
