"""Allow a meeting assistant to wait for Google sign-in."""

import sqlalchemy as sa
from alembic import op

revision = "e193bc5da8f1"
down_revision = "d727e062212a"
branch_labels = None
depends_on = None

ACTIVE_STATES = "'queued', 'joining', 'authenticating', 'waiting', 'live'"


def upgrade() -> None:
    op.drop_index("uq_meeting_one_active_per_agent", table_name="meeting")
    where = sa.text(f"state IN ({ACTIVE_STATES})")
    op.create_index(
        "uq_meeting_one_active_per_agent", "meeting", ["owner_id", "agent_id"], unique=True,
        sqlite_where=where, postgresql_where=where,
    )


def downgrade() -> None:
    op.drop_index("uq_meeting_one_active_per_agent", table_name="meeting")
    where = sa.text("state IN ('queued', 'joining', 'waiting', 'live')")
    op.create_index(
        "uq_meeting_one_active_per_agent", "meeting", ["owner_id", "agent_id"], unique=True,
        sqlite_where=where, postgresql_where=where,
    )
