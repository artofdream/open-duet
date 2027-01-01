"""The shared knowledge base (BL-197): one table of owner-written entries and which agents may read each; no existing row changes."""
from alembic import context, op
from app.db.types import BigIntPK, JSONValue, UTCDateTime
import sqlalchemy as sa

revision = "d8e1f4a7c235"
down_revision = "d3e5a7c9b1f4"
branch_labels = None
depends_on = None


def upgrade():
    names = set() if context.is_offline_mode() else set(sa.inspect(op.get_bind()).get_table_names())
    if context.is_offline_mode() or "knowledge_entry" not in names:
        op.create_table(
            "knowledge_entry",
            sa.Column("id", BigIntPK, sa.Identity(always=True), primary_key=True),
            sa.Column("owner_id", sa.String(), nullable=False),
            sa.Column("title", sa.String(), nullable=False),
            sa.Column("body", sa.Text(), nullable=False),
            sa.Column("all_agents", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("agent_ids", JSONValue, nullable=False),
            sa.Column("created_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", UTCDateTime, nullable=False, server_default=sa.func.now()),
            sqlite_autoincrement=True,
        )
        op.create_index("ix_knowledge_entry_owner", "knowledge_entry", ["owner_id"])


def downgrade():
    op.drop_table("knowledge_entry")
