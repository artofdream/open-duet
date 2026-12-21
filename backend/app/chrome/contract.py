"""Wire contract (`chrome-v1`) between the Chrome extension and backend (BL-184)."""

from typing import Literal
from urllib.parse import urlsplit, urlunsplit

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, field_validator, model_validator

CHROME_CONTRACT_VERSION = "chrome-v1"
PRESENCE_TTL_SECONDS = 75.0
COMMAND_TIMEOUT_SECONDS = 120.0
PING_INTERVAL_SECONDS = 20.0
MAX_PRESENCE_TABS = 50
MAX_URL_LENGTH = 2048
MAX_TITLE_LENGTH = 300
MAX_TEXT_LENGTH = 45_000
MAX_INPUT_TEXT_LENGTH = 10_000
MAX_IMAGE_LENGTH = 1_200_000  # ~800 KB base64 JPEG with encoding headroom


def sanitize_tab_url(raw_url: str, *, strip_query: bool = False) -> str:
    """Validate an http(s) URL, drop credentials always, and optionally drop query/fragment."""
    if not isinstance(raw_url, str):
        raise ValueError("URL must be a string.")
    trimmed = raw_url.strip()
    if not trimmed or len(trimmed) > MAX_URL_LENGTH:
        raise ValueError(f"URL length must be 1..{MAX_URL_LENGTH} characters.")
    parts = urlsplit(trimmed)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.hostname:
        raise ValueError("Only http:// and https:// URLs with a host are accepted.")
    # Strip any userinfo (user:pass@) from netloc.
    host = parts.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = f"{host}:{parts.port}" if parts.port else host
    path = parts.path or "/"
    if strip_query:
        return urlunsplit((scheme, netloc, path, "", ""))
    return urlunsplit((scheme, netloc, path, parts.query, parts.fragment))


class PresenceTab(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictInt = Field(ge=1)
    url: str = Field(min_length=1, max_length=MAX_URL_LENGTH)
    title: str = Field(default="", max_length=MAX_TITLE_LENGTH)
    active: StrictBool = False

    @field_validator("url")
    @classmethod
    def _clean_url(cls, value: str) -> str:
        return sanitize_tab_url(value, strip_query=True)


class PresencePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sharing: StrictBool
    tabs: list[PresenceTab] = Field(default_factory=list, max_length=MAX_PRESENCE_TABS)


class CommandTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ref: str | None = Field(default=None, min_length=1, max_length=80)
    selector: str | None = Field(default=None, min_length=1, max_length=1000)
    text: str | None = Field(default=None, min_length=1, max_length=500)
    x: float | None = Field(default=None, ge=0, le=100000)
    y: float | None = Field(default=None, ge=0, le=100000)

    @model_validator(mode="after")
    def _has_locator(self):
        has_point = self.x is not None or self.y is not None
        if has_point and (self.x is None or self.y is None):
            raise ValueError("Point target must provide both x and y.")
        if self.ref is None and self.selector is None and self.text is None and not has_point:
            raise ValueError("Target must specify ref, selector, text, or x/y point.")
        return self


CommandKind = Literal[
    "open",
    "navigate",
    "snapshot",
    "screenshot",
    "click",
    "type",
    "press",
    "scroll",
    "wait_for",
    "close_tab",
]

ErrorCode = Literal["denied", "not-shared", "not-found", "timeout", "failed"]


class ChromeCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=64)
    kind: CommandKind
    tab_id: StrictInt | None = Field(default=None, ge=1)
    url: str | None = Field(default=None, max_length=MAX_URL_LENGTH)
    direction: Literal["back", "forward", "reload"] | None = None
    target: CommandTarget | None = None
    text: str | None = Field(default=None, max_length=MAX_INPUT_TEXT_LENGTH)
    key: str | None = Field(default=None, max_length=80)
    delta_x: StrictInt | None = Field(default=None, ge=-50000, le=50000)
    delta_y: StrictInt | None = Field(default=None, ge=-50000, le=50000)
    timeout_ms: StrictInt | None = Field(default=None, ge=100, le=115_000)
    snapshot: StrictBool = False

    @field_validator("url")
    @classmethod
    def _validate_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return sanitize_tab_url(value, strip_query=False)


class CommandResultTab(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: StrictInt = Field(ge=1)
    url: str = Field(max_length=MAX_URL_LENGTH)
    title: str = Field(default="", max_length=MAX_TITLE_LENGTH)

    @field_validator("url")
    @classmethod
    def _clean_tab_url(cls, value: str) -> str:
        return sanitize_tab_url(value, strip_query=True)


class CommandResultBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(default="", max_length=MAX_TEXT_LENGTH)
    image: str | None = Field(default=None, max_length=MAX_IMAGE_LENGTH)
    tab: CommandResultTab | None = None


class CommandResultPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=64)
    ok: StrictBool
    result: CommandResultBody | None = None
    code: ErrorCode | None = None
    error: str | None = Field(default=None, max_length=1000)

    @model_validator(mode="after")
    def _consistent_outcome(self):
        if self.ok and self.result is None:
            raise ValueError("Successful answers must carry result.")
        if not self.ok and self.code is None:
            raise ValueError("Failed answers must carry code.")
        return self
