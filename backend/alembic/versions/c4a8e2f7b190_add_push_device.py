"""Phones that asked for push alerts.

Revision ID: c4a8e2f7b190
Revises: b7e2c9f4a1d6
"""
from alembic import context, op
import sqlalchemy as sa

revision = "c4a8e2f7b190"
down_revision = "b7e2c9f4a1d6"
branch_labels = None
depends_on = None


def upgrade():
    # Checked first, so a re-run after a crash completes it.
    if not context.is_offline_mode() and sa.inspect(op.get_bind()).has_table("push_device"):
        return
    big = sa.BigInteger().with_variant(sa.Integer(), "sqlite")
    op.create_table(
        "push_device",
        sa.Column("id", big, sa.Identity(always=True), primary_key=True),
        sa.Column("session_id", sa.BigInteger(), nullable=False),
        sa.Column("token", sa.String(), nullable=False),
        sa.Column("registered_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("sent", sa.JSON(), nullable=True),
        sqlite_autoincrement=True,
    )
    op.create_index("uq_push_device_session_id", "push_device", ["session_id"], unique=True)


def downgrade():
    op.drop_table("push_device")
