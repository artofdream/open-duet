"""Agents: an owner switch to continue a stopped turn by itself (off by default); no existing row changes."""
from alembic import context, op
import sqlalchemy as sa

revision = "c4e8a1d7f203"
down_revision = "b7d2a4f6c901"
branch_labels = None
depends_on = None


def _agent_columns() -> set[str]:
    return set() if context.is_offline_mode() else {c["name"] for c in sa.inspect(op.get_bind()).get_columns("agent")}


def upgrade() -> None:
    if context.is_offline_mode() or "auto_continue" not in _agent_columns():
        op.add_column("agent", sa.Column("auto_continue", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    if context.is_offline_mode() or "auto_continue" in _agent_columns():
        with op.batch_alter_table("agent") as batch_op:
            batch_op.drop_column("auto_continue")
