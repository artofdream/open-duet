from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app import agent_shares
from app.schemas.computer import ComputerSummary
from app.services import agent_skills
from app.services import tool_scope as tool_scope_svc

ApprovalMode = Literal["ask", "accept_edits", "approve_for_me", "plan", "full_access"]
OutboundPolicy = Literal["ask", "allow"]
ReplyStyle = Literal["default", "conversational"]
WorksOn = Literal["auto", "cloud", "private", "local", "browser", "off"]


class AgentDraftRequest(BaseModel):
    """One sentence about the job, for a first draft of a new agent."""

    model_config = ConfigDict(extra="forbid")

    description: str = Field(min_length=1, max_length=1000)
    provider: str | None = Field(default=None, max_length=64)

    @field_validator("description")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("description is required")
        return value


class AgentDraftResponse(BaseModel):
    name: str
    title: str
    instructions: str
    source: Literal["model", "fallback"]


class CheckWorkConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    enabled: bool = False
    checker_agent_id: int | None = Field(default=None, ge=1)


class OverviewSetupItem(BaseModel):
    id: str
    label: str
    done: bool
    section: str


class AgentOverviewResponse(BaseModel):
    agent_id: int
    who: dict
    setup: list[OverviewSetupItem]
    summary: dict


class PromptPreviewSection(BaseModel):
    id: str
    label: str
    text: str
    bytes: int


class AgentPromptPreviewResponse(BaseModel):
    sections: list[PromptPreviewSection]
    total_bytes: int
    approx_tokens: int
    note: str

# Standing instructions are capped in bytes, not characters, so the limit means
# the same thing in every language.
INSTRUCTIONS_MAX_BYTES = 24_000


def _one_line(value: str, what: str) -> str:
    value = value.strip()
    if not value:
        raise ValueError(f"{what} must not be blank")
    if "\n" in value or "\r" in value:
        raise ValueError(f"{what} must fit on one line")
    return value


def _instructions_fit(value: str) -> str:
    if len(value.encode("utf-8")) > INSTRUCTIONS_MAX_BYTES:
        raise ValueError(f"instructions must be at most {INSTRUCTIONS_MAX_BYTES} bytes")
    return value


def _optional_line(value: str | None) -> str | None:
    """A title: one line, or null/blank for none."""
    if value is None or not value.strip():
        return None
    return _one_line(value, "title")


class AgentFolderItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=60)
    emoji: str | None = Field(default=None, max_length=16)

    @field_validator("id")
    @classmethod
    def _clean_id(cls, value: str) -> str:
        return _one_line(value, "folder id")

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str) -> str:
        return _one_line(value, "folder name")

    @field_validator("emoji")
    @classmethod
    def _clean_emoji(cls, value: str | None) -> str | None:
        if value is None:
            return None
        trimmed = value.strip()
        return trimmed or None


class SidebarSectionOrderRequest(BaseModel):
    sections: list[str] = Field(default_factory=list, max_length=100)

    @field_validator("sections")
    @classmethod
    def _clean_sections(cls, value: list[str]) -> list[str]:
        seen: set[str] = set()
        cleaned: list[str] = []
        for item in value:
            name = _one_line(item, "section")[:80]
            if name not in seen:
                seen.add(name)
                cleaned.append(name)
        return cleaned


class SidebarSectionRenameRequest(BaseModel):
    old_name: str = Field(min_length=1, max_length=80)
    new_name: str = Field(min_length=1, max_length=80)

    @field_validator("old_name", "new_name")
    @classmethod
    def _clean(cls, value: str) -> str:
        return _one_line(value, "section")


class SidebarSectionRemoveRequest(BaseModel):
    name: str = Field(min_length=1, max_length=80)

    @field_validator("name")
    @classmethod
    def _clean(cls, value: str) -> str:
        return _one_line(value, "section")


class SidebarSectionOrderResponse(BaseModel):
    sections: list[str]


class ShareEntry(BaseModel):
    """One account's share of a mailbox in an update request (checked again in routers/agents.py)."""

    model_config = ConfigDict(extra="forbid")

    percent: int = Field(ge=1, le=100, strict=True)
    pins: list[str] | None = Field(default=None, max_length=agent_shares.MAX_PINS)
    reshuffle: bool = False

    @field_validator("pins")
    @classmethod
    def _pins(cls, value):
        if value is not None and any(not pin or len(pin) > agent_shares.MAX_PIN_LENGTH for pin in value):
            raise ValueError("a pin is a thread id of at most 200 characters")
        return value


class AgentCreateRequest(BaseModel):
    make_lead: bool = False
    name: str = Field(min_length=1, max_length=80)
    # A short role line and a longer description, for lists and pickers.
    title: str | None = Field(default=None, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    instructions: str = ""
    # An engine id from GET /api/v1/engines; an unknown one is a 422, and the
    # model is checked against it (422 `unknown_model`).
    provider: str = Field(default="claude", min_length=1, max_length=64)
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=64)
    # Omitted: the agent gets its own folder under the default workspace root.
    # Otherwise an absolute path (or `~/...`) to an existing folder.
    workspace_path: str | None = Field(default=None, max_length=1000)
    approval_mode: ApprovalMode = "ask"
    pinned: bool = False
    section: str | None = Field(default=None, max_length=80)
    sidebar_order: int = 0
    folders: list[AgentFolderItem] = Field(default_factory=list, max_length=50)
    memory_enabled: bool = True
    # Before each turn, add relevant notes and earlier conversations to the
    # person's message (docs/MEMORY.md). Has no effect while memory is off.
    recall_enabled: bool = True
    # Quiet background memory upkeep: a model call that files facts noticed in
    # conversations (docs/MEMORY.md). Has no effect while memory is off.
    memory_upkeep: bool = True
    # A model writes the summary when a long conversation is folded (docs/MEMORY.md).
    compaction_summary: bool = True
    # The helper model may write this agent's background texts when its own engine cannot.
    use_helper: bool = True
    coding_tools: bool = False
    # Optional: another engine (and its model; null for its default) a turn
    # moves to when this agent's engine refuses it for a usage or rate limit
    # before starting on it (docs/ENGINES.md). It must differ from `provider`.
    fallback_provider: str | None = Field(default=None, min_length=1, max_length=64)
    fallback_model: str | None = Field(default=None, max_length=200)
    # A named Claude account id; null is the default account.
    claude_account: str | None = Field(default=None, max_length=64)
    # Optional first contents of the agent's notes (MEMORY.md).
    starter_notes: str | None = Field(default=None, max_length=256 * 1024)
    tool_scope: dict | None = None
    tools_off: list[str] = Field(default_factory=list)
    works_on: WorksOn = "auto"
    outbound_policy: OutboundPolicy = "ask"
    reply_style: ReplyStyle = "default"
    check_work: CheckWorkConfig | None = None
    cache_keep_warm: bool | None = None
    is_department_lead: bool = False
    managed_sections: list[str] | None = None
    auto_continue: bool = False

    @field_validator("tool_scope")
    @classmethod
    def _create_tool_scope(cls, value: dict | None) -> dict | None:
        return tool_scope_svc.validate_tool_scope(value)

    @field_validator("tools_off")
    @classmethod
    def _create_tools_off(cls, value: list[str]) -> list[str]:
        return tool_scope_svc.validate_tools_off(value)

    @field_validator("name")
    @classmethod
    def _name_one_line(cls, value: str) -> str:
        return _one_line(value, "name")

    @field_validator("title")
    @classmethod
    def _title_one_line(cls, value: str | None) -> str | None:
        return _optional_line(value)

    @field_validator("section")
    @classmethod
    def _section_one_line(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return _one_line(value, "section")

    @field_validator("instructions")
    @classmethod
    def _instructions_size(cls, value: str) -> str:
        return _instructions_fit(value)


class AgentUpdateRequest(BaseModel):
    """Change any of these; send at least one. `title`, `description`, `model`, `effort`
    and `workspace_path` accept an explicit null to go back to the default."""

    make_lead: bool | None = None
    name: str | None = Field(default=None, min_length=1, max_length=80)
    title: str | None = Field(default=None, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    instructions: str | None = None
    # Another engine. Its conversations keep the engine they started on; a
    # change without `model` goes back to the new engine's default model.
    provider: str | None = Field(default=None, min_length=1, max_length=64)
    model: str | None = Field(default=None, max_length=200)
    effort: str | None = Field(default=None, max_length=64)
    workspace_path: str | None = Field(default=None, max_length=1000)
    approval_mode: ApprovalMode | None = None
    pinned: bool | None = None
    section: str | None = Field(default=None, max_length=80)
    sidebar_order: int | None = None
    main_thread_id: int | None = Field(default=None, ge=1)
    folders: list[AgentFolderItem] | None = Field(default=None, max_length=50)
    memory_enabled: bool | None = None
    recall_enabled: bool | None = None
    memory_upkeep: bool | None = None
    compaction_summary: bool | None = None
    use_helper: bool | None = None
    coding_tools: bool | None = None
    # Connected apps this agent may read, {app: "read"}; {} or null turns them all off.
    connector_scopes: dict[str, str] | None = None
    # Exact Composio account IDs the agent may use, keyed by app. Empty denies all accounts.
    connector_account_scopes: dict[str, list[str]] | None = None
    # The share of a mailbox the agent may see, {"gmail": {account id: {percent, pins?, reshuffle?}}}. Omitted keeps it,
    # {} or null clears it (the whole mailbox). The server keeps each account's seed; `reshuffle` picks a new share.
    connector_shares: dict[str, dict[str, ShareEntry]] | None = None
    # An explicit null removes the fallback engine (and its model).
    fallback_provider: str | None = Field(default=None, min_length=1, max_length=64)
    fallback_model: str | None = Field(default=None, max_length=200)
    # A named Claude account id; null is the default account.
    claude_account: str | None = Field(default=None, max_length=64)
    tool_scope: dict | None = None
    tools_off: list[str] | None = None
    works_on: WorksOn | None = None
    outbound_policy: OutboundPolicy | None = None
    reply_style: ReplyStyle | None = None
    check_work: CheckWorkConfig | None = None
    cache_keep_warm: bool | None = None
    is_department_lead: bool | None = None
    managed_sections: list[str] | None = None
    auto_continue: bool | None = None
    archived: bool | None = None

    @field_validator("tool_scope")
    @classmethod
    def _update_tool_scope(cls, value: dict | None) -> dict | None:
        return tool_scope_svc.validate_tool_scope(value)

    @field_validator("tools_off")
    @classmethod
    def _update_tools_off(cls, value: list[str] | None) -> list[str] | None:
        return None if value is None else tool_scope_svc.validate_tools_off(value)

    @field_validator("name")
    @classmethod
    def _name_one_line(cls, value: str | None) -> str | None:
        return None if value is None else _one_line(value, "name")

    @field_validator("title")
    @classmethod
    def _title_one_line(cls, value: str | None) -> str | None:
        return _optional_line(value)

    @field_validator("section")
    @classmethod
    def _section_one_line(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return _one_line(value, "section")

    @field_validator("instructions")
    @classmethod
    def _instructions_size(cls, value: str | None) -> str | None:
        return None if value is None else _instructions_fit(value)

    @model_validator(mode="after")
    def _something_to_change(self):
        if not self.model_fields_set:
            raise ValueError("send at least one field to change")
        for field in ("name", "instructions", "provider", "approval_mode", "pinned", "sidebar_order", "folders", "memory_enabled", "recall_enabled", "memory_upkeep", "compaction_summary", "use_helper", "coding_tools", "tools_off", "works_on", "outbound_policy", "reply_style", "archived"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} cannot be null")
        return self


class AgentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    title: str | None
    description: str | None
    instructions: str
    provider: str
    model: str | None
    effort: str | None = None
    # Null: a thread started from this agent gets its own folder, named by the
    # agent's id, under the default workspace root.
    workspace_path: str | None
    approval_mode: ApprovalMode
    pinned: bool
    section: str | None = None
    sidebar_order: int = 0
    main_thread_id: int | None = None
    folders: list[AgentFolderItem] = Field(default_factory=list)
    memory_enabled: bool
    recall_enabled: bool = True
    memory_upkeep: bool = True
    compaction_summary: bool = True
    use_helper: bool = True
    coding_tools: bool = False
    fallback_provider: str | None = None
    fallback_model: str | None = None
    claude_account: str | None = None
    tool_scope: dict | None = None
    tools_off: list[str] = Field(default_factory=list)
    works_on: WorksOn = "auto"
    outbound_policy: OutboundPolicy = "ask"
    reply_style: ReplyStyle = "default"
    check_work: dict | None = None
    cache_keep_warm: bool | None = None
    auto_continue: bool = False
    connector_scopes: dict | None = None
    connector_account_scopes: dict[str, list[str]] = Field(default_factory=dict)
    # {"gmail": {account id: {"percent": 1-100, "pins": [...]}}}; never the seed. No entry means the whole mailbox.
    connector_shares: dict = Field(default_factory=dict)
    archived_at: datetime | None
    created_at: datetime
    updated_at: datetime
    # The agent's own computer (docs/COMPUTERS.md), or null: its turns then
    # run on this machine. Manage it under /agents/{id}/computer.
    team_id: int | None = None
    delegation_enabled: bool = True
    is_department_lead: bool = False
    managed_sections: list[str] | None = None
    created_by_agent_id: int | None = None
    instructions_reviewed_at: datetime | None = None
    computer_id: int | None = None
    computer: ComputerSummary | None = None
    # Derived, never stored: true when the agent has a Customer support skill (services/agent_skills.is_support_worker).
    is_support_worker: bool = False

    @model_validator(mode="after")
    def _support_worker(self):
        self.is_support_worker = agent_skills.is_support_worker(self.id)
        return self

    @field_validator("connector_shares", mode="before")
    @classmethod
    def _no_seed(cls, value):
        # The seed decides which threads are in a share, so no response carries it, whatever builds one.
        return agent_shares.public(value)


class AgentMemoryResponse(BaseModel):
    """The agent's notes and how much of them loads into a turn."""

    model_config = ConfigDict(from_attributes=True)

    path: str
    text: str
    # Send back as `expected_hash` so a save never overwrites a change the
    # agent made in the meantime.
    hash: str
    lines: int
    bytes: int
    loaded_lines: int
    loaded_bytes: int
    truncated: bool
    max_lines: int
    max_bytes: int
    enabled: bool
    # Entries whose `until` day has passed (not loaded, still in the file).
    expired: int = 0
    expired_lines: int = 0
    # Set on a save: how many things that looked like secrets were replaced.
    redacted: int = 0


class AgentMemoryWriteRequest(BaseModel):
    text: str
    expected_hash: str | None = Field(default=None, max_length=64)


class AgentExportResponse(BaseModel):
    file_name: str
    # The portable file itself, to be saved as JSON.
    document: dict
    # Parts in which something that looked like a secret was replaced.
    redacted: list[str]
    # Topic notes left out because the file would be too large (their names).
    skipped: list[str] = []


class AgentImportRequest(BaseModel):
    document: dict
    # False leaves the file's notes out even when it carries some.
    include_notes: bool = True
    # False leaves the file's skills out. Imported skills always start off.
    include_skills: bool = True


class AgentMigrationProfilePreview(BaseModel):
    key: str
    name: str
    title: str | None
    # A normalized native agent package; send it to the existing import API.
    document: dict
    skipped: list[str]
    redacted: list[str]


class AgentMigrationPreviewResponse(BaseModel):
    format: Literal["suparagent.agent-migration"]
    version: Literal[1]
    source: Literal["grok", "hermes"]
    profiles: list[AgentMigrationProfilePreview]
    skipped: list[str]


class OpenBotDatabaseProfilePreview(BaseModel):
    key: str
    name: str
    title: str
    instructions: str
    document: dict


class OpenBotDatabasePreviewResponse(BaseModel):
    schema_version: int
    profiles: list[OpenBotDatabaseProfilePreview]


# --- topic notes, the journal and proposed notes (docs/MEMORY.md) ------------------------


class TopicInfoResponse(BaseModel):
    name: str
    title: str | None
    aliases: list[str]
    bytes: int
    modified_at: datetime


class TopicListResponse(BaseModel):
    topics: list[TopicInfoResponse]
    max_topics: int
    max_bytes: int
    folder: str


class TopicDocResponse(BaseModel):
    name: str
    path: str
    text: str
    # Send back as `expected_hash`; a note not created yet has the hash of "".
    hash: str
    bytes: int
    exists: bool
    redacted: int = 0


class TopicWriteRequest(BaseModel):
    text: str
    expected_hash: str | None = Field(default=None, max_length=64)


class MemoryJournalRow(BaseModel):
    id: str
    at: datetime
    path: str
    # person | proposal | undo
    actor: str
    # For upkeep rows, the step: capture | tidy | organize
    via: str | None = None
    # created | edited | deleted
    kind: str
    before_hash: str | None
    after_hash: str | None
    diff: str
    added: int
    removed: int
    can_undo: bool
    reason: str | None = None


class MemoryProposalResponse(BaseModel):
    id: str
    at: datetime
    # The person's own words the proposal quotes.
    text: str
    # The line Accept appends.
    line: str
    target: str
    thread_id: int | None
    thread_title: str | None
    turn_id: int | None


class MemoryProposalAcceptRequest(BaseModel):
    # The line to save instead of the proposed one (edited by the person).
    line: str | None = Field(default=None, max_length=2000)
    # A topic file name (travel.md) instead of MEMORY.md.
    target: str | None = Field(default=None, max_length=80)
