"""Routines that never wait for an approval.

Existing routines keep waiting (server default false); the owner switches each one on. New routines ask for it by
default in the request schema.
"""
from alembic import context, op
import sqlalchemy as sa

revision = "a9d3e7c1f5b2"
down_revision = "e193bc5da8f1"
branch_labels = None
depends_on = None


def upgrade():
    if context.is_offline_mode() or "never_wait" not in {c["name"] for c in sa.inspect(op.get_bind()).get_columns("routine")}:
        op.add_column("routine", sa.Column("never_wait", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade():
    op.drop_column("routine", "never_wait")
