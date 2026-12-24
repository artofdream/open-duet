"""Durable Google Meet session state, independent of the live bot process."""

from datetime import datetime

from sqlalchemy import BigInteger, Index, String, func, text
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.db.types import JSONValue, UTCDateTime


class Meeting(Base):
    __tablename__ = "meeting"
    __table_args__ = (
        Index("ix_meeting_owner_thread_created", "owner_id", "thread_id", "created_at"),
        Index("ix_meeting_owner_state", "owner_id", "state"),
        Index("ix_meeting_owner_state_join_at", "owner_id", "state", "join_at"),
        Index(
            "uq_meeting_one_active_per_agent",
            "owner_id", "agent_id",
            unique=True,
            sqlite_where=text("state IN ('queued', 'joining', 'authenticating', 'waiting', 'live')"),
            postgresql_where=text("state IN ('queued', 'joining', 'authenticating', 'waiting', 'live')"),
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    agent_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    thread_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    provider: Mapped[str] = mapped_column(String(16), nullable=False, default="meet", server_default="meet")
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    url: Mapped[str] = mapped_column(String(2048), nullable=False)
    disclosure: Mapped[str] = mapped_column(String(500), nullable=False)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="queued", server_default="queued")
    join_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    reply_name: Mapped[str | None] = mapped_column(String(80), nullable=True)
    transcript_path: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    events: Mapped[list] = mapped_column(JSONValue, nullable=False, default=list)
    recap: Mapped[dict | None] = mapped_column(JSONValue, nullable=True)
    failure: Mapped[str | None] = mapped_column(String(500), nullable=True)
    recap_status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    recap_turn_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
    live_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    notice_posted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), onupdate=func.now(), nullable=False)
