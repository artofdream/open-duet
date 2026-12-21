"""User profile endpoints (display name, avatar, bio, email)."""

from asyncio import to_thread
from typing import Optional
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field

from app.auth.middleware import principal_of
from app.desktop import account, profile as desktop_profile
from app.services import user_profile
from app.services.local_access_policy import require_local_access

router = APIRouter(prefix="/profile", tags=["Profile"], dependencies=[Depends(require_local_access)])


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Optional[str] = Field(default=None, max_length=120)
    avatar_url: Optional[str] = Field(default=None, max_length=1_000_000)  # Support data URLs or http URLs
    bio: Optional[str] = Field(default=None, max_length=500)


@router.get("")
async def get_profile(request: Request):
    """Read the user profile: saved name and avatar, with fallback to desktop account email/user id."""
    return await _resolved_profile(request, await to_thread(user_profile.read_profile))


async def _resolved_profile(request: Request, saved: dict):

    # Read account email and profile if desktop profile is active
    signed_in = False
    email = None
    account_name = None
    account_avatar = None
    if desktop_profile.active():
        try:
            status = await account.get_manager().status()
            if status.get("signed_in"):
                signed_in = True
                email = status.get("email")
                account_name = status.get("name")
                account_avatar = status.get("avatar_url")
        except Exception:
            pass

    principal = principal_of(request.scope)
    user_id = str(principal.session_id) if (principal and principal.session_id) else (principal.label if principal and principal.label else "local")
    is_admin = principal.is_admin if principal else True

    local_name = None
    if not signed_in:
        local_name, email = await to_thread(user_profile.detect_system_identity)
    default_name = saved.get("name") or account_name or (
        email.split("@")[0] if signed_in and email else local_name
    ) or "User"

    effective_avatar = saved.get("avatar_url") or account_avatar

    return {
        "name": default_name,
        "avatar_url": effective_avatar,
        "bio": saved.get("bio"),
        "email": email,
        "user_id": user_id,
        "is_admin": is_admin,
        "signed_in": signed_in,
        "updated_at": saved.get("updated_at"),
    }


@router.put("")
async def update_profile(data: ProfileUpdate, request: Request):
    """Update profile display name, avatar, and/or bio."""
    saved = user_profile.write_profile(**data.model_dump(exclude_unset=True))
    return {"ok": True, **await _resolved_profile(request, saved)}
