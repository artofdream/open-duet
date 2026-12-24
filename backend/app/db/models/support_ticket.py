from datetime import datetime

from sqlalchemy import BigInteger, ForeignKey, Identity, Index, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.db.types import BigIntPK, UTCDateTime

TICKET_STATUSES = ("review", "open", "attention", "waiting", "resolved", "ignored", "skipped")


class SupportTicket(Base):
    """One support mail thread seen as a ticket (BL-196).

    A ticket is a view over a Gmail thread plus this small local record. Nothing here is ever written back to
    Gmail: the status lives only in Open Dots, so the owner's mailbox is unchanged. `status` is one of
    TICKET_STATUSES (checked in the service, not the database): `review` is new mail nobody has sorted yet (the worker or the owner decides), `open` is a request confirmed as support that needs an answer, `attention` is mail the owner must act on that is not a customer asking for help (a vendor balance, a failed payment, an account or legal notice), `waiting` is waiting
    on the customer, `resolved` is closed, `skipped` is something the owner chose not to act on (not a support request and not handled: they skip it from the chat, with an optional reason in `summary`; only a later customer message reopens it), `ignored` is not a support request (dismissed by the owner or by the clean-up of automated mail; only a later customer reply reopens it). `last_customer_at` is the time of the newest customer message the app
    has seen; a customer message newer than that, and newer than `status_changed_at`, reopens the ticket.
    `summary` is the short close-out note, written by the agent (or by the owner) when the ticket is resolved.
    `chat_thread_id` names the app conversation about this ticket and carries no foreign key, so deleting that
    conversation never deletes the ticket."""

    __tablename__ = "support_ticket"
    __table_args__ = (
        Index("uq_support_ticket_thread", "agent_id", "account_id", "thread_id", unique=True),
        Index("ix_support_ticket_agent_status", "agent_id", "status", "last_message_at"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    agent_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("agent.id", name="fk_support_ticket_agent_id", ondelete="CASCADE"), nullable=False
    )
    account_id: Mapped[str] = mapped_column(String, nullable=False)
    thread_id: Mapped[str] = mapped_column(String, nullable=False)
    subject: Mapped[str | None] = mapped_column(String, nullable=True)
    customer: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, nullable=False, default="open", server_default="open")
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    summary_by: Mapped[str | None] = mapped_column(String, nullable=True)
    last_message_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_customer_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    status_changed_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
    resolved_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    reopened_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    chat_thread_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # How important the ticket is: urgent, high, normal or low (checked in the service), why, and when it was set.
    # A customer message newer than `priority_at` means the rank may be stale. Never changes the status.
    priority: Mapped[str | None] = mapped_column(String, nullable=True)
    priority_reason: Mapped[str | None] = mapped_column(String, nullable=True)
    priority_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), onupdate=func.now(), nullable=False)
