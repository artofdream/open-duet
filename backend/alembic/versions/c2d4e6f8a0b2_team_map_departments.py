"""add department_meta table, team coordination policy, and agent department lead fields

Revision ID: c2d4e6f8a0b2
Revises: f2b6d8a0c4e1
Create Date: 2026-12-03 12:05:00.000000

"""
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa


revision: str = "c2d4e6f8a0b2"
down_revision: Union[str, Sequence[str], None] = "f2b6d8a0c4e1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _tables() -> set[str]:
    if context.is_offline_mode():
        return set()
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    if context.is_offline_mode():
        return set()
    return {col["name"] for col in sa.inspect(op.get_bind()).get_columns(table)}


def upgrade() -> None:
    tables = _tables()
    if "department_meta" not in tables:
        op.create_table(
            "department_meta",
            sa.Column(
                "id",
                sa.BigInteger().with_variant(sa.Integer(), "sqlite"),
                sa.Identity(always=True),
                primary_key=True,
            ),
            sa.Column("owner_id", sa.String(), nullable=False),
            sa.Column("name", sa.String(length=80), nullable=False),
            sa.Column("memory_key", sa.String(length=64), nullable=False),
            sa.Column("brief", sa.Text(), nullable=True),
            sa.Column("defaults", sa.JSON(), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sqlite_autoincrement=True,
        )
        op.create_index("uq_department_meta_owner_name", "department_meta", ["owner_id", "name"], unique=True)

    team_cols = _columns("team") if "team" in tables or context.is_offline_mode() else set()
    if "coordination" not in team_cols:
        op.add_column("team", sa.Column("coordination", sa.JSON(), nullable=True))

    agent_cols = _columns("agent") if "agent" in tables or context.is_offline_mode() else set()
    if "is_department_lead" not in agent_cols:
        op.add_column(
            "agent",
            sa.Column("is_department_lead", sa.Boolean(), nullable=False, server_default=sa.false()),
        )
    if "managed_sections" not in agent_cols:
        op.add_column("agent", sa.Column("managed_sections", sa.JSON(), nullable=True))


def downgrade() -> None:
    tables = _tables()
    if "department_meta" in tables or context.is_offline_mode():
        op.drop_index("uq_department_meta_owner_name", table_name="department_meta")
        op.drop_table("department_meta")

    team_cols = _columns("team") if "team" in tables or context.is_offline_mode() else set()
    if "coordination" in team_cols or context.is_offline_mode():
        with op.batch_alter_table("team") as batch_op:
            batch_op.drop_column("coordination")

    agent_cols = _columns("agent") if "agent" in tables or context.is_offline_mode() else set()
    for name in ("managed_sections", "is_department_lead"):
        if name in agent_cols or context.is_offline_mode():
            with op.batch_alter_table("agent") as batch_op:
                batch_op.drop_column(name)
