"""An agent can be given coding tools: web search, subagents, a to-do list and skills.

Revision ID: b7e2c9f4a1d6
Revises: a9d3e7c1f5b2
"""
from alembic import context, op
import sqlalchemy as sa

revision = "b7e2c9f4a1d6"
down_revision = "a9d3e7c1f5b2"
branch_labels = None
depends_on = None


def upgrade():
    # Checked first, so a re-run after a crash completes it.
    offline = context.is_offline_mode()
    if offline or "coding_tools" not in {c["name"] for c in sa.inspect(op.get_bind()).get_columns("agent")}:
        op.add_column("agent", sa.Column("coding_tools", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade():
    with op.batch_alter_table("agent") as batch:
        batch.drop_column("coding_tools")
