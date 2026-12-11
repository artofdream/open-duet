"""add routine model/effort overrides, encrypted hmac secret, and call pause/last_run tracking

Revision ID: f2b3c4d5e6f7
Revises: e1a2b3c4d5e6
Create Date: 2026-12-02 10:40:00.000000

"""
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


revision: str = "f2b3c4d5e6f7"
down_revision: Union[str, Sequence[str], None] = "e1a2b3c4d5e6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_ROUTINE_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("model_override", sa.Column("model_override", sa.String(), nullable=True)),
    ("effort_override", sa.Column("effort_override", sa.String(), nullable=True)),
    ("webhook_hmac_secret_enc", sa.Column("webhook_hmac_secret_enc", sa.Text(), nullable=True)),
)

_CALL_COLS: tuple[tuple[str, sa.Column], ...] = (
    ("paused", sa.Column("paused", sa.Boolean(), nullable=False, server_default=sa.false())),
    ("last_run_at", sa.Column("last_run_at", sa.DateTime(timezone=True), nullable=True)),
)


def _fresh_col(col: sa.Column) -> sa.Column:
    return col.copy()


def upgrade() -> None:
    if context.is_offline_mode():
        for _, col in _ROUTINE_COLS:
            op.add_column("routine", _fresh_col(col))
        for _, col in _CALL_COLS:
            op.add_column("calendar_call", _fresh_col(col))
        return

    inspector = sa.inspect(op.get_bind())
    routine_cols = {c["name"] for c in inspector.get_columns("routine")}
    for name, col in _ROUTINE_COLS:
        if name not in routine_cols:
            op.add_column("routine", _fresh_col(col))

    if "calendar_call" in set(inspector.get_table_names()):
        call_cols = {c["name"] for c in inspector.get_columns("calendar_call")}
        for name, col in _CALL_COLS:
            if name not in call_cols:
                op.add_column("calendar_call", _fresh_col(col))


def downgrade() -> None:
    if context.is_offline_mode():
        for name, _ in reversed(_CALL_COLS):
            op.drop_column("calendar_call", name)
        for name, _ in reversed(_ROUTINE_COLS):
            op.drop_column("routine", name)
        return

    inspector = sa.inspect(op.get_bind())
    if "calendar_call" in set(inspector.get_table_names()):
        call_cols = {c["name"] for c in inspector.get_columns("calendar_call")}
        for name, _ in reversed(_CALL_COLS):
            if name in call_cols:
                op.drop_column("calendar_call", name)

    routine_cols = {c["name"] for c in inspector.get_columns("routine")}
    for name, _ in reversed(_ROUTINE_COLS):
        if name in routine_cols:
            op.drop_column("routine", name)
