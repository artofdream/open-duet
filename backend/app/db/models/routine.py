from datetime import datetime

from sqlalchemy import BigInteger, Boolean, ForeignKey, Identity, Index, Integer, String, Text, func, text
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.sql import expression

from app.db.base import Base
from app.db.types import BigIntPK, JSONValue, UTCDateTime

# Checked in the service, not the database, so adding one never needs a table
# rebuild on SQLite.
ROUTINE_RUN_STATES = (
    "queued", "running", "needs_input", "completed", "failed", "missed", "skipped", "interrupted", "cancelled",
)
ACTIVE_RUN_STATES = ("queued", "running", "needs_input")
# "retry" is a new attempt of a failed run (Routine.retry_limit).
ROUTINE_TRIGGERS = ("schedule", "manual", "webhook", "retry", "app_event", "startup", "limit_reset")
# The triggers whose runs read connected apps like a scheduled run (BL-177). A webhook run does not: its text is outside text.
SCHEDULED_TRIGGERS = ("schedule", "manual", "app_event")
ROUTINE_APP_TRIGGERS = ("schedule", "manual", "app_event", "startup", "limit_reset")
ROUTINE_DELIVERY_MODES = ("run", "post")
OVERLAP_POLICIES = ("skip", "queue")
WEBHOOK_ATTEMPT_OUTCOMES = ("accepted", "captured", "duplicate", "ignored", "rejected")


class Routine(Base):
    """A prompt that one local agent runs on a schedule, by webhook, or by
    hand (docs/ROUTINES.md). Every run is a new conversation of that agent."""

    __tablename__ = "routine"
    __table_args__ = (
        # Serves the scheduler's "what is due" query.
        Index("ix_routine_paused_next_run_at", "paused", "next_run_at"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    # No foreign key: deleting an agent must not be blocked by its routines; a
    # routine whose agent is gone fails its next run and is paused.
    agent_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    name: Mapped[str] = mapped_column(String, nullable=False)
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    schedule_kind: Mapped[str] = mapped_column(String, nullable=False)
    schedule_spec: Mapped[dict] = mapped_column(JSONValue, nullable=False, default=dict)
    timezone: Mapped[str] = mapped_column(String, nullable=False, default="UTC", server_default="UTC")
    paused: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=expression.false()
    )
    # Optional new-mail trigger beside the schedule (BL-177): {"app": "gmail", "account_id": ..., "query": ...,
    # "debounce_minutes": 5, "max_runs_per_day": 12, "quiet": {"from": "20:00", "to": "07:00"}}. Null = none.
    app_event: Mapped[dict | None] = mapped_column(JSONValue, nullable=True)
    # Why the app paused it (agent gone), not set when a person pauses it.
    paused_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    next_run_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    run_limit_minutes: Mapped[int] = mapped_column(
        Integer, nullable=False, default=30, server_default="30"
    )
    approval_mode: Mapped[str] = mapped_column(
        String, nullable=False, default="ask", server_default="ask"
    )
    approval_timeout_minutes: Mapped[int] = mapped_column(
        Integer, nullable=False, default=30, server_default="30"
    )
    # A run never waits for the owner: what would need a card is refused at once (sandboxed commands and edits in the
    # workspace still run where the engine can keep them there).
    never_wait: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=expression.false())
    catch_up_minutes: Mapped[int] = mapped_column(
        Integer, nullable=False, default=60, server_default="60"
    )
    # How many times a failed run is tried again (0 = never), and how long
    # after the failure each new attempt starts.
    retry_limit: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    retry_delay_minutes: Mapped[int] = mapped_column(
        Integer, nullable=False, default=5, server_default="5"
    )
    quiet_reporting: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=expression.false())
    connected_app_grants: Mapped[list] = mapped_column(JSONValue, nullable=False, default=list, server_default="[]")
    uninterrupted_access: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=expression.false())
    # SHA-256 hex of the webhook secret; null means the webhook is off. The
    # secret itself is never stored.
    webhook_secret_hash: Mapped[str | None] = mapped_column(String, nullable=True)
    duration_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=30, server_default="30")
    computer: Mapped[str | None] = mapped_column(String, nullable=True)
    model_override: Mapped[str | None] = mapped_column(String, nullable=True)
    effort_override: Mapped[str | None] = mapped_column(String, nullable=True)
    same_conversation: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=expression.false()
    )
    results_thread_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    delivery_mode: Mapped[str] = mapped_column(String, nullable=False, default="run", server_default="run")
    group_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    overlap_policy: Mapped[str] = mapped_column(String, nullable=False, default="skip", server_default="skip")
    run_on_startup: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=expression.false()
    )
    max_runs: Mapped[int | None] = mapped_column(Integer, nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    quiet_window: Mapped[dict | None] = mapped_column(JSONValue, nullable=True)
    webhook_event_types: Mapped[list] = mapped_column(JSONValue, nullable=False, default=list, server_default="[]")
    webhook_payload_filter: Mapped[dict] = mapped_column(JSONValue, nullable=False, default=dict, server_default="{}")
    webhook_hmac_secret_hash: Mapped[str | None] = mapped_column(String, nullable=True)
    webhook_hmac_secret_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    webhook_max_pending: Mapped[int] = mapped_column(Integer, nullable=False, default=3, server_default="3")
    webhook_delivery_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    failure_streak: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    skipped_runs: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_skipped_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_run_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime, server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, server_default=func.now(), onupdate=func.now(), nullable=False
    )


class RoutineRun(Base):
    """One run of a routine, or a record of an occurrence that did not run
    (missed, skipped)."""

    __tablename__ = "routine_run"
    __table_args__ = (
        Index("ix_routine_run_routine_id_created_at", "routine_id", "created_at"),
        Index("ix_routine_run_state", "state"),
        # A scheduled occurrence is recorded at most once, so two schedulers
        # (or a retry after a crash) cannot both start it.
        Index(
            "uq_routine_run_occurrence",
            "routine_id",
            "scheduled_for",
            unique=True,
            sqlite_where=text("trigger = 'schedule'"),
            postgresql_where=text("trigger = 'schedule'"),
        ),
        # One queued wake per time slot for a routine woken by new mail (BL-177).
        Index(
            "uq_routine_run_app_event_slot",
            "routine_id",
            "scheduled_for",
            unique=True,
            sqlite_where=text("trigger = 'app_event'"),
            postgresql_where=text("trigger = 'app_event'"),
        ),
        # A failed run gets at most one new attempt, so two schedulers that
        # both settle it cannot both queue a retry.
        Index("uq_routine_run_retry_of", "retry_of", unique=True),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    routine_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("routine.id", name="fk_routine_run_routine_id_routine"), nullable=False
    )
    connected_app_grants: Mapped[list] = mapped_column(JSONValue, nullable=False, default=list, server_default="[]")
    uninterrupted_access: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=expression.false())
    capability_snapshot: Mapped[dict] = mapped_column(JSONValue, nullable=False, default=dict, server_default="{}")
    trigger: Mapped[str] = mapped_column(String, nullable=False)
    state: Mapped[str] = mapped_column(String, nullable=False, default="queued", server_default="queued")
    scheduled_for: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # The exact text sent to the agent (a webhook run includes its payload).
    prompt: Mapped[str | None] = mapped_column(Text, nullable=True)
    # The conversation and turn the run used. No foreign keys: deleting a
    # conversation keeps the run history.
    thread_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    turn_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    outcome: Mapped[str | None] = mapped_column(String, nullable=True)
    outcome_details: Mapped[dict | None] = mapped_column(JSONValue, nullable=True)
    result: Mapped[str | None] = mapped_column(Text, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # While needs_input: since when. waited_seconds totals earlier waits, which
    # the run limit does not count.
    waiting_since: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    waited_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    # 1 for a first try; a retry has the failed run's attempt + 1 and its id.
    attempt: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    retry_of: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    seen_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    trigger_payload: Mapped[dict | None] = mapped_column(JSONValue, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime, server_default=func.now(), nullable=False
    )


class RoutineAppAction(Base):
    """Durable connector decision receipt, and at-most-once write reservation."""

    __tablename__ = "routine_app_action"
    __table_args__ = (
        Index("uq_routine_app_action_request", "run_id", "account_id", "request_key", unique=True),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    run_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("routine_run.id", name="fk_routine_app_action_run_id", ondelete="CASCADE"), nullable=False
    )
    tool: Mapped[str] = mapped_column(String, nullable=False)
    account_id: Mapped[str] = mapped_column(String, nullable=False)
    request_key: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, nullable=False)
    code: Mapped[str | None] = mapped_column(String, nullable=True)
    result: Mapped[dict | None] = mapped_column(JSONValue, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)


class WebhookReceipt(Base):
    """A bounded retry window for an accepted webhook, committed with its run."""

    __tablename__ = "routine_webhook_receipt"
    __table_args__ = (Index("ix_routine_webhook_receipt_expires_at", "expires_at"),)

    routine_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("routine.id", ondelete="CASCADE"), primary_key=True
    )
    key_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    payload_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    run_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("routine_run.id", ondelete="CASCADE"), nullable=False
    )
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)


class RoutineWebhookAttempt(Base):
    """Recent inbound webhook delivery log (accepted, duplicate, ignored, rejected)."""

    __tablename__ = "routine_webhook_attempt"
    __table_args__ = (
        Index("ix_routine_webhook_attempt_routine_created", "routine_id", "created_at"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    routine_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("routine.id", name="fk_routine_webhook_attempt_routine_id", ondelete="CASCADE"),
        nullable=False,
    )
    outcome: Mapped[str] = mapped_column(String, nullable=False)
    status_code: Mapped[int] = mapped_column(Integer, nullable=False)
    event_name: Mapped[str | None] = mapped_column(String, nullable=True)
    delivery_id: Mapped[str | None] = mapped_column(String, nullable=True)
    preview: Mapped[str | None] = mapped_column(Text, nullable=True)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    run_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    thread_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime, server_default=func.now(), nullable=False
    )


class CalendarCall(Base):
    """Scheduled multi-agent room call displayed and managed on the Automations calendar."""

    __tablename__ = "calendar_call"
    __table_args__ = (
        Index("ix_calendar_call_owner_next_run", "owner_id", "next_run_at"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    name: Mapped[str] = mapped_column(String, nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="", server_default="")
    agent_ids: Mapped[list] = mapped_column(JSONValue, nullable=False, default=list, server_default="[]")
    schedule_kind: Mapped[str] = mapped_column(String, nullable=False, default="once", server_default="once")
    schedule_spec: Mapped[dict] = mapped_column(JSONValue, nullable=False, default=dict, server_default="{}")
    timezone: Mapped[str] = mapped_column(String, nullable=False, default="UTC", server_default="UTC")
    duration_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=30, server_default="30")
    room_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    paused: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=expression.false())
    last_run_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    next_run_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime, server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime, server_default=func.now(), onupdate=func.now(), nullable=False
    )
