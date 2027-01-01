"""add durable meeting sessions

Revision ID: fac028d17a41
Revises: f9a6c1e4d850
Create Date: 2026-12-22 12:00:00.000000
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "fac028d17a41"
down_revision: Union[str, Sequence[str], None] = "f9a6c1e4d850"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "meeting",
        sa.Column("id", sa.String(length=36), nullable=False),
        sa.Column("owner_id", sa.String(), nullable=False),
        sa.Column("agent_id", sa.BigInteger(), nullable=False),
        sa.Column("thread_id", sa.BigInteger(), nullable=False),
        sa.Column("provider", sa.String(length=16), server_default="meet", nullable=False),
        sa.Column("title", sa.String(length=160), nullable=False),
        sa.Column("url", sa.String(length=2048), nullable=False),
        sa.Column("disclosure", sa.String(length=500), nullable=False),
        sa.Column("transcription_token_hash", sa.String(length=64), nullable=False),
        sa.Column("state", sa.String(length=16), server_default="queued", nullable=False),
        sa.Column("bot_id", sa.String(length=64), nullable=True),
        sa.Column("transcript_path", sa.String(length=2048), nullable=True),
        sa.Column("events", sa.JSON(), nullable=False),
        sa.Column("recap", sa.JSON(), nullable=True),
        sa.Column("failure", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("live_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("notice_posted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_meeting"),
    )
    op.create_index("ix_meeting_owner_thread_created", "meeting", ["owner_id", "thread_id", "created_at"])
    op.create_index("ix_meeting_owner_state", "meeting", ["owner_id", "state"])
    op.create_index(
        "uq_meeting_one_active_per_agent", "meeting", ["owner_id", "agent_id"], unique=True,
        sqlite_where=sa.text("state IN ('queued', 'joining', 'waiting', 'live')"),
        postgresql_where=sa.text("state IN ('queued', 'joining', 'waiting', 'live')"),
    )


def downgrade() -> None:
    op.drop_index("uq_meeting_one_active_per_agent", table_name="meeting")
    op.drop_index("ix_meeting_owner_state", table_name="meeting")
    op.drop_index("ix_meeting_owner_thread_created", table_name="meeting")
    op.drop_table("meeting")
