"""The shared knowledge base's request and answer shapes (services/knowledge_base.py)."""
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class KnowledgeEntryIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(max_length=400)
    body: str = Field(max_length=20000)
    all_agents: bool = True
    agent_ids: list[int] = Field(default_factory=list, max_length=200)


class KnowledgeEntryOut(BaseModel):
    id: int
    title: str
    body: str
    all_agents: bool
    agent_ids: list[int]
    created_at: datetime
    updated_at: datetime


class KnowledgeList(BaseModel):
    entries: list[KnowledgeEntryOut]
    max_entries: int
    max_title: int
    max_body: int
