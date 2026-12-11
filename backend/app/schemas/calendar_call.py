from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class CalendarCallCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=20_000)
    agent_ids: list[int] = Field(min_length=1, max_length=12)
    schedule_kind: Literal["once", "daily", "weekdays"] = "once"
    schedule_spec: dict = Field(default_factory=dict)
    timezone: str = Field(default="UTC", min_length=1, max_length=64)
    duration_minutes: int = Field(default=30, ge=5, le=240)
    paused: bool = False


class CalendarCallUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=20_000)
    agent_ids: list[int] | None = Field(default=None, min_length=1, max_length=12)
    schedule_kind: Literal["once", "daily", "weekdays"] | None = None
    schedule_spec: dict | None = None
    timezone: str | None = Field(default=None, min_length=1, max_length=64)
    duration_minutes: int | None = Field(default=None, ge=5, le=240)
    paused: bool | None = None


class CalendarCallResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    owner_id: str
    name: str
    description: str
    agent_ids: list[int]
    schedule_kind: str
    schedule_spec: dict
    timezone: str
    duration_minutes: int
    room_id: int | None = None
    paused: bool = False
    last_run_at: datetime | None = None
    next_run_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
