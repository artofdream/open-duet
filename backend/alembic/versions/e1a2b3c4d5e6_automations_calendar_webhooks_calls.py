"""add automations calendar, webhook attempts, and extended routine controls

Revision ID: e1a2b3c4d5e6
Revises: d5e6f7a8b9c0
Create Date: 2026-12-01 16:55:00.000000

"""
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


revision: str = "e1a2b3c4d5e6"
down_revision: Union[str, Sequence[str], None] = "d5e6f7a8b9c0"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_ROUTINE_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("duration_minutes", sa.Column("duration_minutes", sa.Integer(), nullable=False, server_default="30")),
    ("computer", sa.Column("computer", sa.String(), nullable=True)),
    ("same_conversation", sa.Column("same_conversation", sa.Boolean(), nullable=False, server_default=sa.false())),
    ("results_thread_id", sa.Column("results_thread_id", sa.BigInteger(), nullable=True)),
    ("delivery_mode", sa.Column("delivery_mode", sa.String(), nullable=False, server_default="run")),
    ("group_id", sa.Column("group_id", sa.BigInteger(), nullable=True)),
    ("overlap_policy", sa.Column("overlap_policy", sa.String(), nullable=False, server_default="skip")),
    ("run_on_startup", sa.Column("run_on_startup", sa.Boolean(), nullable=False, server_default=sa.false())),
    ("max_runs", sa.Column("max_runs", sa.Integer(), nullable=True)),
    ("expires_at", sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True)),
    ("quiet_window", sa.Column("quiet_window", sa.JSON(), nullable=True)),
    ("webhook_event_types", sa.Column("webhook_event_types", sa.JSON(), nullable=False, server_default=sa.text("'[]'"))),
    ("webhook_payload_filter", sa.Column("webhook_payload_filter", sa.JSON(), nullable=False, server_default=sa.text("'{}'"))),
    ("webhook_hmac_secret_hash", sa.Column("webhook_hmac_secret_hash", sa.String(), nullable=True)),
    ("webhook_max_pending", sa.Column("webhook_max_pending", sa.Integer(), nullable=False, server_default="3")),
    ("webhook_delivery_count", sa.Column("webhook_delivery_count", sa.Integer(), nullable=False, server_default="0")),
    ("failure_streak", sa.Column("failure_streak", sa.Integer(), nullable=False, server_default="0")),
    ("skipped_runs", sa.Column("skipped_runs", sa.Integer(), nullable=False, server_default="0")),
    ("last_skipped_at", sa.Column("last_skipped_at", sa.DateTime(timezone=True), nullable=True)),
)

_RUN_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("seen_at", sa.Column("seen_at", sa.DateTime(timezone=True), nullable=True)),
    ("trigger_payload", sa.Column("trigger_payload", sa.JSON(), nullable=True)),
)

_APP_EVENT_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("app", sa.Column("app", sa.String(), nullable=False, server_default="gmail")),
    ("delivery", sa.Column("delivery", sa.String(), nullable=False, server_default="instant")),
    ("config", sa.Column("config", sa.JSON(), nullable=False, server_default=sa.text("'{}'"))),
    ("filter_spec", sa.Column("filter_spec", sa.JSON(), nullable=False, server_default=sa.text("'{}'"))),
)


def _fresh_col(col: sa.Column) -> sa.Column:
    return col.copy()


def _create_new_tables(existing: set[str] | None) -> None:
    if existing is None or "routine_webhook_attempt" not in existing:
        op.create_table(
            "routine_webhook_attempt",
            sa.Column("id", sa.BigInteger().with_variant(sa.Integer(), "sqlite"), sa.Identity(always=True), nullable=False),
            sa.Column("routine_id", sa.BigInteger(), nullable=False),
            sa.Column("outcome", sa.String(), nullable=False),
            sa.Column("status_code", sa.Integer(), nullable=False),
            sa.Column("event_name", sa.String(), nullable=True),
            sa.Column("delivery_id", sa.String(), nullable=True),
            sa.Column("preview", sa.Text(), nullable=True),
            sa.Column("reason", sa.Text(), nullable=True),
            sa.Column("run_id", sa.BigInteger(), nullable=True),
            sa.Column("thread_id", sa.BigInteger(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.ForeignKeyConstraint(
                ["routine_id"],
                ["routine.id"],
                name="fk_routine_webhook_attempt_routine_id",
                ondelete="CASCADE",
            ),
            sa.PrimaryKeyConstraint("id"),
            sqlite_autoincrement=True,
        )
        op.create_index(
            "ix_routine_webhook_attempt_routine_created",
            "routine_webhook_attempt",
            ["routine_id", "created_at"],
        )

    if existing is None or "calendar_call" not in existing:
        op.create_table(
            "calendar_call",
            sa.Column("id", sa.BigInteger().with_variant(sa.Integer(), "sqlite"), sa.Identity(always=True), nullable=False),
            sa.Column("owner_id", sa.String(), nullable=False),
            sa.Column("name", sa.String(), nullable=False),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column("agent_ids", sa.JSON(), nullable=False, server_default=sa.text("'[]'")),
            sa.Column("schedule_kind", sa.String(), nullable=False, server_default="once"),
            sa.Column("schedule_spec", sa.JSON(), nullable=False, server_default=sa.text("'{}'")),
            sa.Column("timezone", sa.String(), nullable=False, server_default="UTC"),
            sa.Column("duration_minutes", sa.Integer(), nullable=False, server_default="30"),
            sa.Column("room_id", sa.BigInteger(), nullable=True),
            sa.Column("next_run_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.PrimaryKeyConstraint("id"),
            sqlite_autoincrement=True,
        )
        op.create_index("ix_calendar_call_owner_next_run", "calendar_call", ["owner_id", "next_run_at"])


def upgrade() -> None:
    if context.is_offline_mode():
        for _, col in _ROUTINE_COLS:
            op.add_column("routine", _fresh_col(col))
        for _, col in _RUN_COLS:
            op.add_column("routine_run", _fresh_col(col))
        for _, col in _APP_EVENT_COLS:
            op.add_column("app_event_trigger", _fresh_col(col))
        _create_new_tables(None)
        return

    inspector = sa.inspect(op.get_bind())
    routine_cols = {c["name"] for c in inspector.get_columns("routine")}
    for name, col in _ROUTINE_COLS:
        if name not in routine_cols:
            op.add_column("routine", _fresh_col(col))

    run_cols = {c["name"] for c in inspector.get_columns("routine_run")}
    for name, col in _RUN_COLS:
        if name not in run_cols:
            op.add_column("routine_run", _fresh_col(col))

    app_cols = {c["name"] for c in inspector.get_columns("app_event_trigger")}
    for name, col in _APP_EVENT_COLS:
        if name not in app_cols:
            op.add_column("app_event_trigger", _fresh_col(col))

    existing_tables = set(inspector.get_table_names())
    _create_new_tables(existing_tables)


def downgrade() -> None:
    if context.is_offline_mode():
        op.drop_index("ix_calendar_call_owner_next_run", table_name="calendar_call")
        op.drop_table("calendar_call")
        op.drop_index("ix_routine_webhook_attempt_routine_created", table_name="routine_webhook_attempt")
        op.drop_table("routine_webhook_attempt")
        for name, _ in reversed(_APP_EVENT_COLS):
            op.drop_column("app_event_trigger", name)
        for name, _ in reversed(_RUN_COLS):
            op.drop_column("routine_run", name)
        for name, _ in reversed(_ROUTINE_COLS):
            op.drop_column("routine", name)
        return

    inspector = sa.inspect(op.get_bind())
    existing_tables = set(inspector.get_table_names())
    if "calendar_call" in existing_tables:
        op.drop_index("ix_calendar_call_owner_next_run", table_name="calendar_call")
        op.drop_table("calendar_call")
    if "routine_webhook_attempt" in existing_tables:
        op.drop_index("ix_routine_webhook_attempt_routine_created", table_name="routine_webhook_attempt")
        op.drop_table("routine_webhook_attempt")

    for table, cols in (
        ("app_event_trigger", _APP_EVENT_COLS),
        ("routine_run", _RUN_COLS),
        ("routine", _ROUTINE_COLS),
    ):
        present = {c["name"] for c in inspector.get_columns(table)}
        for name, _ in reversed(cols):
            if name in present:
                op.drop_column(table, name)
