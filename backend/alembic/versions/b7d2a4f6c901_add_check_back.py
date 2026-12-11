"""Check-backs: a time an agent chose to return to a conversation; no existing row changes."""
from alembic import context, op
from app.db.types import UTCDateTime
import sqlalchemy as sa

revision = "b7d2a4f6c901"
down_revision = "283b4ab68fdf"
branch_labels = None
depends_on = None


def upgrade():
    names = set() if context.is_offline_mode() else set(sa.inspect(op.get_bind()).get_table_names())
    if context.is_offline_mode() or "check_back" not in names:
        op.create_table(
            "check_back",
            sa.Column("id", sa.String(), primary_key=True),
            sa.Column("owner_id", sa.String(), nullable=False),
            sa.Column("agent_id", sa.BigInteger(), nullable=False),
            sa.Column("thread_id", sa.BigInteger(), nullable=False),
            sa.Column("note", sa.Text(), nullable=False),
            sa.Column("due_at", UTCDateTime, nullable=False),
            sa.Column("status", sa.String(), nullable=False, server_default="pending"),
            sa.Column("created_turn_id", sa.BigInteger(), nullable=True),
            sa.Column("fired_turn_id", sa.BigInteger(), nullable=True),
            sa.Column("detail", sa.Text(), nullable=True),
            sa.Column("created_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
        )
        op.create_index("ix_check_back_status_due", "check_back", ["status", "due_at"])
        op.create_index("ix_check_back_thread_status", "check_back", ["thread_id", "status"])


def downgrade():
    op.drop_table("check_back")
