"""Contracts for hosted meeting capture (BL-182).

The first supported provider is Google Meet. A disclosure message is required
so a bot never starts capturing a call without telling its participants.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Literal
from urllib.parse import urlsplit

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator


MEET_HOST = "meet.google.com"
MEET_CODE = re.compile(r"^[a-z]{3}-[a-z]{4}-[a-z]{3}$")
MEETING_DISCLOSURE = (
    "This is an AI meeting assistant. The conversation is being transcribed "
    "to create meeting notes and action items."
)


def normalize_meet_url(value: str) -> str:
    """Accept a canonical Google Meet call URL and reject lookalike hosts."""
    raw = value.strip()
    try:
        parsed = urlsplit(raw)
        host = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
    except ValueError:
        raise ValueError("Enter a valid Google Meet link.") from None
    parts = [part for part in parsed.path.split("/") if part]
    if (
        parsed.scheme != "https"
        or host != MEET_HOST
        or port not in (None, 443)
        or parsed.username is not None
        or parsed.password is not None
        or len(parts) != 1
        or not MEET_CODE.fullmatch(parts[0])
    ):
        raise ValueError("Only a Google Meet call link is supported.")
    return f"https://{MEET_HOST}/{parts[0]}"


class MeetingJoinRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(min_length=1, max_length=2048)
    title: str | None = Field(default=None, max_length=160)
    join_at: AwareDatetime | None = None
    reply_name: str | None = Field(default=None, min_length=2, max_length=80)

    @field_validator("url")
    @classmethod
    def google_meet_only(cls, value: str) -> str:
        return normalize_meet_url(value)

    @field_validator("join_at")
    @classmethod
    def future_time(cls, value: datetime | None) -> datetime | None:
        if value is not None and value <= datetime.now(UTC):
            raise ValueError("Choose a start time in the future.")
        return value


    @field_validator("reply_name")
    @classmethod
    def clean_reply_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        name = " ".join(value.split())
        if len(name) < 2 or not any(character.isalnum() for character in name):
            raise ValueError("Enter the name participants will use to address the assistant.")
        return name


class MeetingInviteRequest(BaseModel):
    invite: str = Field(min_length=1, max_length=128_000)
    time_zone: str | None = Field(default=None, max_length=100)


class MeetingAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(min_length=1, max_length=1000)
    owner: str | None = Field(default=None, max_length=160)


class MeetingRecap(BaseModel):
    model_config = ConfigDict(extra="forbid")

    summary: str = Field(min_length=1, max_length=12_000)
    actions: list[MeetingAction] = Field(default_factory=list, max_length=100)


class MeetingResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    thread_id: int
    provider: Literal["meet"] = "meet"
    title: str
    url: str
    state: Literal["scheduled", "queued", "joining", "authenticating", "waiting", "live", "ended", "failed", "cancelled"]
    join_at: datetime | None = None
    reply_name: str | None = None
    transcript_path: str | None = None
    recap: MeetingRecap | None = None
    recap_status: Literal["pending", "running", "ready", "failed"] | None = None
    failure: str | None = None
    created_at: datetime
    ended_at: datetime | None = None
    stopping: bool = False


class MeetingListResponse(BaseModel):
    meetings: list[MeetingResponse]
