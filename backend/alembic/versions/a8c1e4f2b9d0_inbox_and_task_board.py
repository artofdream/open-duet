"""add unified inbox fields, inbox_seen_ask table, thread last_read_seq, and task board DAG/dispatch columns

Revision ID: a8c1e4f2b9d0
Revises: f2b3c4d5e6f7
Create Date: 2026-12-02 13:38:00.000000

"""
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


revision: str = "a8c1e4f2b9d0"
down_revision: Union[str, Sequence[str], None] = "f2b3c4d5e6f7"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_NOTIFICATION_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("agent_id", sa.Column("agent_id", sa.BigInteger(), nullable=True)),
    ("job_id", sa.Column("job_id", sa.BigInteger(), nullable=True)),
    ("work_item_id", sa.Column("work_item_id", sa.BigInteger(), nullable=True)),
    ("group_kind", sa.Column("group_kind", sa.String(), nullable=False, server_default="for_you")),
    ("reason", sa.Column("reason", sa.String(), nullable=True)),
    ("dedup_key", sa.Column("dedup_key", sa.String(), nullable=True)),
    ("done_at", sa.Column("done_at", sa.DateTime(timezone=True), nullable=True)),
)

_THREAD_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("last_read_seq", sa.Column("last_read_seq", sa.BigInteger(), nullable=False, server_default="0")),
)

_WORK_ITEM_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("room_id", sa.Column("room_id", sa.BigInteger(), nullable=True)),
    ("needs_ids", sa.Column("needs_ids", sa.JSON(), nullable=False, server_default="[]")),
    ("labels", sa.Column("labels", sa.JSON(), nullable=False, server_default="{}")),
    ("holder_agent_id", sa.Column("holder_agent_id", sa.BigInteger(), nullable=True)),
    ("holder_since", sa.Column("holder_since", sa.DateTime(timezone=True), nullable=True)),
    ("attempts", sa.Column("attempts", sa.Integer(), nullable=False, server_default="0")),
    ("question_text", sa.Column("question_text", sa.Text(), nullable=True)),
    ("question_asked_at", sa.Column("question_asked_at", sa.DateTime(timezone=True), nullable=True)),
    ("later_at", sa.Column("later_at", sa.DateTime(timezone=True), nullable=True)),
    ("later_note", sa.Column("later_note", sa.Text(), nullable=True)),
    ("later_count", sa.Column("later_count", sa.Integer(), nullable=False, server_default="0")),
    ("result_text", sa.Column("result_text", sa.Text(), nullable=True)),
    ("execution_mode", sa.Column("execution_mode", sa.String(), nullable=False, server_default="manual")),
    ("approval_mode", sa.Column("approval_mode", sa.String(), nullable=False, server_default="ask")),
    ("created_by_kind", sa.Column("created_by_kind", sa.String(), nullable=False, server_default="person")),
    ("created_by_id", sa.Column("created_by_id", sa.String(), nullable=True)),
)


def _fresh_col(col: sa.Column) -> sa.Column:
    return col.copy()


def _create_inbox_seen_ask() -> None:
    op.create_table(
        "inbox_seen_ask",
        sa.Column(
            "id",
            sa.BigInteger().with_variant(sa.Integer(), "sqlite"),
            sa.Identity(always=True),
            primary_key=True,
            nullable=False,
        ),
        sa.Column("owner_id", sa.String(), nullable=False),
        sa.Column("ask_key", sa.String(), nullable=False),
        sa.Column("seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("unread_override", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("owner_id", "ask_key", name="uq_inbox_seen_ask_owner_key"),
        sqlite_autoincrement=True,
    )


def upgrade() -> None:
    if context.is_offline_mode():
        for _, col in _NOTIFICATION_COLS:
            op.add_column("notification", _fresh_col(col))
        for _, col in _THREAD_COLS:
            op.add_column("thread", _fresh_col(col))
        for _, col in _WORK_ITEM_COLS:
            op.add_column("work_item", _fresh_col(col))
        _create_inbox_seen_ask()
        return

    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())

    if "notification" in tables:
        cols = {c["name"] for c in inspector.get_columns("notification")}
        for name, col in _NOTIFICATION_COLS:
            if name not in cols:
                op.add_column("notification", _fresh_col(col))

    if "thread" in tables:
        cols = {c["name"] for c in inspector.get_columns("thread")}
        for name, col in _THREAD_COLS:
            if name not in cols:
                op.add_column("thread", _fresh_col(col))

    if "work_item" in tables:
        cols = {c["name"] for c in inspector.get_columns("work_item")}
        for name, col in _WORK_ITEM_COLS:
            if name not in cols:
                op.add_column("work_item", _fresh_col(col))

    if "inbox_seen_ask" not in tables:
        _create_inbox_seen_ask()


def downgrade() -> None:
    if context.is_offline_mode():
        op.drop_table("inbox_seen_ask")
        for name, _ in reversed(_WORK_ITEM_COLS):
            op.drop_column("work_item", name)
        for name, _ in reversed(_THREAD_COLS):
            op.drop_column("thread", name)
        for name, _ in reversed(_NOTIFICATION_COLS):
            op.drop_column("notification", name)
        return

    inspector = sa.inspect(op.get_bind())
    tables = set(inspector.get_table_names())
    if "inbox_seen_ask" in tables:
        op.drop_table("inbox_seen_ask")

    for table_name, specs in (
        ("work_item", _WORK_ITEM_COLS),
        ("thread", _THREAD_COLS),
        ("notification", _NOTIFICATION_COLS),
    ):
        if table_name not in tables:
            continue
        cols = {c["name"] for c in inspector.get_columns(table_name)}
        names = [name for name, _ in reversed(specs) if name in cols]
        if op.get_bind().dialect.name == "sqlite":
            # batch_alter_table would rebuild the table (copy, DROP TABLE, rename). That DROP fails with
            # "FOREIGN KEY constraint failed" for a parent table such as thread, and it would also lose the
            # AUTOINCREMENT of the earlier thread-ids migration. None of these columns is indexed or keyed, so
            # SQLite (3.35+) can drop them in place.
            for name in names:
                op.execute(sa.text(f'ALTER TABLE {table_name} DROP COLUMN "{name}"'))
        else:
            for name in names:
                op.drop_column(table_name, name)
