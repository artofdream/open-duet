"""Merge the check-back and inbox/task-board migration branches.

Revision ID: e9f0a1b2c3d4
Revises: a8c1e4f2b9d0, b7d2a4f6c901
"""
from typing import Sequence, Union

revision: str = "e9f0a1b2c3d4"
down_revision: Union[str, Sequence[str], None] = ("a8c1e4f2b9d0", "b7d2a4f6c901")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
