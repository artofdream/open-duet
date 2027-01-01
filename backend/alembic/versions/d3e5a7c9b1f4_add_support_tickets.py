"""Support tickets: a local status record per support mail thread (BL-196); no existing row changes, nothing is written to Gmail."""
from alembic import context, op
from app.db.types import BigIntPK, UTCDateTime
import sqlalchemy as sa

revision = "d3e5a7c9b1f4"
down_revision = "c2d4e6f8a0b2"
branch_labels = None
depends_on = None


def upgrade():
    names = set() if context.is_offline_mode() else set(sa.inspect(op.get_bind()).get_table_names())
    if context.is_offline_mode() or "support_ticket" not in names:
        op.create_table(
            "support_ticket",
            sa.Column("id", BigIntPK, sa.Identity(always=True), primary_key=True),
            sa.Column("owner_id", sa.String(), nullable=False),
            sa.Column("agent_id", sa.BigInteger(), sa.ForeignKey("agent.id", name="fk_support_ticket_agent_id", ondelete="CASCADE"), nullable=False),
            sa.Column("account_id", sa.String(), nullable=False),
            sa.Column("thread_id", sa.String(), nullable=False),
            sa.Column("subject", sa.String(), nullable=True),
            sa.Column("customer", sa.String(), nullable=True),
            sa.Column("status", sa.String(), nullable=False, server_default="open"),
            sa.Column("summary", sa.Text(), nullable=True),
            sa.Column("summary_by", sa.String(), nullable=True),
            sa.Column("last_message_at", UTCDateTime, nullable=True),
            sa.Column("last_customer_at", UTCDateTime, nullable=True),
            sa.Column("status_changed_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
            sa.Column("resolved_at", UTCDateTime, nullable=True),
            sa.Column("reopened_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("chat_thread_id", sa.BigInteger(), nullable=True),
            sa.Column("created_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
            sqlite_autoincrement=True,
        )
        op.create_index("uq_support_ticket_thread", "support_ticket", ["agent_id", "account_id", "thread_id"], unique=True)
        op.create_index("ix_support_ticket_agent_status", "support_ticket", ["agent_id", "status", "last_message_at"])


def downgrade():
    op.drop_table("support_ticket")
