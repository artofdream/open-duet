"""Input/output size bounds, redaction, rate limits, and daily turn caps for MCP gateway (BL-192)."""

import json
import time
from collections import deque
from dataclasses import dataclass
from datetime import UTC, datetime

from app.core.config import settings
from app.services import agent_memory

FIELD_MAX_CHARS = 2_000
RESULT_MAX_CHARS = 200_000
THREAD_TEXT_MAX_CHARS = 40_000
DEFAULT_WAIT_SECONDS = 60
MAX_WAIT_SECONDS = 110


class McpToolError(Exception):
    """Tool-level refusal or validation issue returned as an `isError: true` MCP result."""


class ResultTooLargeError(McpToolError):
    """Serialized response exceeded RESULT_MAX_CHARS; refuses instead of cutting JSON."""


class AuthRevokedError(Exception):
    """Raised when the paired device session was revoked or expired while waiting."""


def truncate_field(text: str, limit: int = FIELD_MAX_CHARS) -> str:
    if len(text) <= limit:
        return text
    removed = len(text) - limit
    return f"{text[:limit]}…[truncated {removed} chars]"


def _strip_images(value):
    """Replace base64 / data-URI image blobs with text placeholders so screenshots never bloat text."""
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.startswith("data:image/"):
            return "[screenshot image omitted]"
        redacted, _ = agent_memory.redact_secrets(value)
        return redacted
    if isinstance(value, dict):
        cleaned = {}
        for k, v in value.items():
            if k in ("image", "screenshot", "image_base64", "data_url") and isinstance(v, str) and len(v) > 100:
                cleaned[k] = "[screenshot image omitted]"
            elif k in ("trigger_url", "share_url") and isinstance(v, str):
                cleaned[k] = "[redacted]"
            else:
                cleaned[k] = _strip_images(v)
        return cleaned
    if isinstance(value, list):
        return [_strip_images(item) for item in value]
    return value


def _truncate_nested(value, field_limit: int = FIELD_MAX_CHARS):
    if isinstance(value, str):
        return truncate_field(value, field_limit)
    if isinstance(value, dict):
        return {k: _truncate_nested(v, field_limit) for k, v in value.items()}
    if isinstance(value, list):
        return [_truncate_nested(item, field_limit) for item in value]
    return value


def project_event(event) -> dict:
    """Redact credentials, drop raw screenshot bytes, and bound tool inputs/outputs."""
    etype = event.type
    data = _strip_images(event.data if isinstance(event.data, dict) else {})
    if etype in ("tool.started", "tool.completed"):
        data = _truncate_nested(data, FIELD_MAX_CHARS)
    elif etype in ("turn.started", "turn.steered"):
        if isinstance(data.get("prompt_text"), str):
            data["prompt_text"] = truncate_field(data["prompt_text"], THREAD_TEXT_MAX_CHARS)
        if isinstance(data.get("text"), str):
            data["text"] = truncate_field(data["text"], THREAD_TEXT_MAX_CHARS)
    elif etype in ("assistant.message", "room.message") and isinstance(data.get("text"), str):
        data["text"] = truncate_field(data["text"], THREAD_TEXT_MAX_CHARS)
    return {
        "seq": event.seq,
        "type": etype,
        "turn_id": event.turn_id,
        "ts": event.created_at.isoformat() if event.created_at else None,
        "data": data,
    }


def event_text_length(projected: dict) -> int:
    data = projected.get("data") or {}
    if isinstance(data, dict):
        for key in ("text", "prompt_text", "output"):
            val = data.get(key)
            if isinstance(val, str):
                return len(val)
    return 0


def serialize_and_check_size(payload: dict) -> str:
    """Serialize structured result and refuse cleanly if it exceeds RESULT_MAX_CHARS."""
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    if len(text) > RESULT_MAX_CHARS:
        raise ResultTooLargeError(
            "This response exceeds the 200,000-character MCP limit. "
            "Narrow your request (use a smaller `limit` or a later `after` event seq)."
        )
    return text


@dataclass
class TokenBudgetTracker:
    """Tracks per-token call rate per minute and daily turn count across UTC days."""

    window_seconds: float = 60.0

    def __post_init__(self) -> None:
        self._calls: dict[str, deque[float]] = {}
        self._daily_turns: dict[tuple[str, str], int] = {}

    def reset(self) -> None:
        self._calls.clear()
        self._daily_turns.clear()

    def check_rate_limit(self, token_key: str, *, now: float | None = None) -> int | None:
        """Record a call if under limit, else return seconds until retry."""
        limit = settings.MCP_SERVER_RATE_LIMIT_PER_MINUTE
        ts = time.monotonic() if now is None else now
        bucket = self._calls.setdefault(token_key, deque())
        cutoff = ts - self.window_seconds
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= limit:
            retry_after = max(1, int(bucket[0] + self.window_seconds - ts) + 1)
            return retry_after
        bucket.append(ts)
        return None

    def try_consume_turn(self, owner_or_token_key: str, *, today: str | None = None) -> int | None:
        """Reserve one daily turn; return remaining cap=0 wait hint or None if permitted."""
        day = today or datetime.now(UTC).strftime("%Y-%m-%d")
        cap = settings.MCP_SERVER_DAILY_TURN_CAP
        key = (owner_or_token_key, day)
        # Drop old day buckets for this key so memory stays bounded.
        for existing in list(self._daily_turns):
            if existing[0] == owner_or_token_key and existing[1] != day:
                del self._daily_turns[existing]
        count = self._daily_turns.get(key, 0)
        if count >= cap:
            return cap
        self._daily_turns[key] = count + 1
        return None

    def release_turn(self, owner_or_token_key: str, *, today: str | None = None) -> None:
        """Return a previously reserved daily turn when the write did not start."""
        day = today or datetime.now(UTC).strftime("%Y-%m-%d")
        key = (owner_or_token_key, day)
        count = self._daily_turns.get(key, 0)
        if count > 1:
            self._daily_turns[key] = count - 1
        else:
            self._daily_turns.pop(key, None)


tracker = TokenBudgetTracker()
