"""Persistence for per-ask read/unread overrides in the unified Inbox."""
from datetime import datetime

from sqlalchemy import Boolean, Identity, String, UniqueConstraint, false, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.db.types import BigIntPK, UTCDateTime


class InboxSeenAsk(Base):
    """Tracks whether an open ask has been marked seen/unseen by the owner without
    answering or dismissing the underlying ask itself."""

    __tablename__ = "inbox_seen_ask"
    __table_args__ = (
        UniqueConstraint("owner_id", "ask_key", name="uq_inbox_seen_ask_owner_key"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    ask_key: Mapped[str] = mapped_column(String, nullable=False)
    seen_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    unread_override: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, nullable=False, server_default=func.now(), onupdate=func.now()
    )
