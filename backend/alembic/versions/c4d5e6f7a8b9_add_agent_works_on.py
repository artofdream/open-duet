"""add agent works_on destination preference

Revision ID: c4d5e6f7a8b9
Revises: 283b4ab68fdf
Create Date: 2026-12-01 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


revision: str = "c4d5e6f7a8b9"
down_revision: Union[str, Sequence[str], None] = "283b4ab68fdf"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    if context.is_offline_mode():
        op.add_column("agent", sa.Column("works_on", sa.String(length=16), nullable=False, server_default="auto"))
        return
    cols = {col["name"] for col in sa.inspect(op.get_bind()).get_columns("agent")}
    if "works_on" not in cols:
        op.add_column("agent", sa.Column("works_on", sa.String(length=16), nullable=False, server_default="auto"))


def downgrade() -> None:
    if context.is_offline_mode():
        op.drop_column("agent", "works_on")
        return
    cols = {col["name"] for col in sa.inspect(op.get_bind()).get_columns("agent")}
    if "works_on" in cols:
        op.drop_column("agent", "works_on")
