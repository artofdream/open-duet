"""Phones that asked for push alerts (app/services/push_alerts.py).

One row per paired device session. A row whose session is revoked or expired
is never sent to and is deleted by the next check.
"""

from datetime import datetime

from sqlalchemy import BigInteger, Identity, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.db.types import BigIntPK, JSONValue, UTCDateTime


class PushDevice(Base):
    __tablename__ = "push_device"
    __table_args__ = (
        Index("uq_push_device_session_id", "session_id", unique=True),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    session_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    token: Mapped[str] = mapped_column(String, nullable=False)
    # Nothing that happened before this is ever sent.
    registered_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    checked_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    # Keys of the alerts already sent, newest last, so none is sent twice.
    sent: Mapped[list | None] = mapped_column(JSONValue, nullable=True)
