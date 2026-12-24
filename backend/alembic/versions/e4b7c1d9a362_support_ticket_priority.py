"""Support tickets: how important a ticket is, as ranked by the worker or the owner (BL-196); three nullable columns, no row changes."""
from alembic import context, op
from app.db.types import UTCDateTime
import sqlalchemy as sa

revision = "e4b7c1d9a362"
down_revision = "d8e1f4a7c235"
branch_labels = None
depends_on = None

COLUMNS = (("priority", sa.String()), ("priority_reason", sa.String()), ("priority_at", UTCDateTime))


def upgrade():
    have = set() if context.is_offline_mode() else {c["name"] for c in sa.inspect(op.get_bind()).get_columns("support_ticket")}
    for name, kind in COLUMNS:
        if context.is_offline_mode() or name not in have:
            op.add_column("support_ticket", sa.Column(name, kind, nullable=True))


def downgrade():
    with op.batch_alter_table("support_ticket") as batch:
        for name, _ in reversed(COLUMNS):
            batch.drop_column(name)
