from datetime import datetime

from sqlalchemy import BigInteger, Index, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.db.types import UTCDateTime


class CheckBack(Base):
    """A time an agent chose to come back to a conversation, with a note to itself (BL-181).

    `thread_id`, `agent_id` and the two turn ids are plain values with no foreign key: deleting the chat or the
    agent must not fail because of a pending check-back, and the service cancels what no longer has a home.
    `status` is pending, fired, cancelled or missed; `detail` says why a check-back did not run."""

    __tablename__ = "check_back"
    __table_args__ = (
        Index("ix_check_back_status_due", "status", "due_at"),
        Index("ix_check_back_thread_status", "thread_id", "status"),
    )

    id: Mapped[str] = mapped_column(String, primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    agent_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    thread_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    note: Mapped[str] = mapped_column(Text, nullable=False)
    due_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    status: Mapped[str] = mapped_column(String, nullable=False, default="pending", server_default="pending")
    created_turn_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    fired_turn_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    detail: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
