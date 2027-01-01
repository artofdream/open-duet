from datetime import datetime

from sqlalchemy import Boolean, Identity, Index, String, Text, func, true
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base
from app.db.types import BigIntPK, JSONValue, UTCDateTime


class KnowledgeEntry(Base):
    """One entry of the shared knowledge base (BL-197): a title and a body the owner wrote.

    `all_agents` true means every agent of the owner may read it; false means only the agents whose ids are in
    `agent_ids` (a JSON list of integers, empty means nobody). The owner alone writes entries; agents only read the
    ones visibility allows, and visibility is enforced in services/knowledge_base.py, never by instruction."""

    __tablename__ = "knowledge_entry"
    __table_args__ = (
        Index("ix_knowledge_entry_owner", "owner_id"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(BigIntPK, Identity(always=True), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    title: Mapped[str] = mapped_column(String, nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    all_agents: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=true())
    agent_ids: Mapped[list] = mapped_column(JSONValue, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, server_default=func.now(), nullable=False)
