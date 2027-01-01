"""merge the meeting and current main migration branches

Revision ID: c1a2b3d4e5f6
Revises: e4b7c1d9a362, fac028d17a41
Create Date: 2026-12-22 12:00:00.000000
"""

from typing import Sequence, Union


revision: str = "c1a2b3d4e5f6"
down_revision: Union[str, Sequence[str], None] = ("e4b7c1d9a362", "fac028d17a41")
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
