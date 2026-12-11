"""Pure task-board rules: DAG dependencies, cycle detection, label validation,
automatic ready promotion, and safe person/agent state transitions."""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Iterable

MAX_NEEDS = 10
MAX_LABELS = 12
MAX_LABEL_KEY = 32
MAX_LABEL_VAL = 80
MAX_OPEN_PER_BOARD = 200
MAX_LATERS = 20
MAX_LATER_MINUTES = 1440
MAX_ATTEMPTS = 3

LABEL_KEY_RE = re.compile(r"^[a-z0-9_-]{1,32}$")


class BoardRuleError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


def validate_labels(raw: object) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise BoardRuleError(422, "board_bad_input", "Labels must be key-value pairs.")
    if len(raw) > MAX_LABELS:
        raise BoardRuleError(422, "board_bad_input", f"A task may have at most {MAX_LABELS} labels.")
    out: dict[str, str] = {}
    for k, v in raw.items():
        key = str(k)
        if not LABEL_KEY_RE.match(key):
            raise BoardRuleError(
                422,
                "board_bad_input",
                f"Label key '{key[:32]}' may contain only lowercase letters, digits, _ or -.",
            )
        if not isinstance(v, str):
            raise BoardRuleError(422, "board_bad_input", f"Label '{key}' must be text.")
        val = " ".join(v.split()).strip()
        if len(val) > MAX_LABEL_VAL:
            raise BoardRuleError(
                422,
                "board_bad_input",
                f"Label '{key}' must be at most {MAX_LABEL_VAL} characters.",
            )
        out[key] = val
    return out


def closes_cycle(
    by_id: dict[int, Iterable[int]], item_id: int | None, needs_ids: list[int]
) -> bool:
    """True when adding `needs_ids` to `item_id` would introduce a dependency cycle."""
    if item_id is None:
        return False
    seen: set[int] = set()
    stack = list(needs_ids)
    while stack:
        cur = stack.pop()
        if cur == item_id:
            return True
        if cur in seen:
            continue
        seen.add(cur)
        stack.extend(by_id.get(cur, ()))
    return False


def validate_needs(
    raw_needs: object,
    *,
    board_items: dict[int, object],
    self_id: int | None = None,
) -> list[int]:
    if raw_needs is None:
        return []
    if not isinstance(raw_needs, list) or any(type(x) is not int for x in raw_needs):
        raise BoardRuleError(422, "board_bad_input", "Dependencies must be a list of task IDs.")
    seen: list[int] = []
    for nid in raw_needs:
        if nid not in seen:
            seen.append(nid)
    if len(seen) > MAX_NEEDS:
        raise BoardRuleError(422, "board_bad_input", f"A task can depend on at most {MAX_NEEDS} other tasks.")
    by_id = {tid: (getattr(obj, "needs_ids", None) or []) for tid, obj in board_items.items()}
    for nid in seen:
        if self_id is not None and nid == self_id:
            raise BoardRuleError(422, "board_bad_input", "A task cannot depend on itself.")
        if nid not in board_items:
            raise BoardRuleError(422, "board_bad_input", f"Dependency task #{nid} does not exist on this board.")
    if closes_cycle(by_id, self_id, seen):
        raise BoardRuleError(
            409,
            "board_cycle",
            "Those dependencies would create a cycle where tasks wait for each other forever.",
        )
    return seen


def needs_met(item_needs: Iterable[int], done_ids: set[int]) -> bool:
    return all(nid in done_ids for nid in item_needs)


def blocked_titles(item_needs: Iterable[int], col_key_by_id: dict[int, str], titles_by_id: dict[int, str]) -> list[str]:
    out: list[str] = []
    for nid in item_needs:
        if col_key_by_id.get(nid) != "done" and nid in titles_by_id:
            out.append(titles_by_id[nid])
    return out


def utcnow() -> datetime:
    return datetime.now(UTC)
