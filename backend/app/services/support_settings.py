"""Per-agent support settings (BL-196): an optional Gmail search filter for support mail and the senders the owner ignores.

Kept in a small JSON file in the agent's own folder, like its skills and notes, so no database change is needed and the
settings go away with the agent's folder. The only part that reaches Gmail is the filter, added in brackets to the
read-only search query of a ticket refresh (inside the share and the other skip rules, never replacing them)."""
import json
import os
import re
import tempfile
from datetime import UTC, datetime

from app.services.agent_memory import agent_home
from app.services import support_ticket_threads

FILE = "support-settings.json"
FILTER_MAX = 200
SENDERS_MAX = 200
AUTO_SORT_CAP_DEFAULT = 200         # threads the worker may sort by itself per day (UTC), per agent
AUTO_SORT_CAP_MAX = 5000
AUTO_DRAFT_CAP_DEFAULT = 10         # automatic drafts per day (UTC), per agent; automatic drafting itself is OFF until the owner turns it on
AUTO_DRAFT_CAP_MAX = 100
SUGGEST_MODES = ("on_open", "on_sort", "off")   # when a suggested reply is prepared (services/support_suggestions.py)
SUGGEST_CAP_DEFAULT = 100           # suggested replies prepared per day (UTC), per agent
SUGGEST_CAP_MAX = 1000
AUTO_SYNC_MINUTES = (0, 15, 30, 60, 240)   # 0 = off (the default); the owner's choice of "sync automatically"
REFERENCE_MAX = 10                  # reference sources the owner may choose per agent
_REPO = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}/[A-Za-z0-9._-]{1,100}$")
_ADDR = re.compile(r"^[a-z0-9._%+'-]+@[a-z0-9.-]+$")


def _path(agent_id: int):
    return agent_home(agent_id) / FILE


def check_filter(value: object) -> str | None:
    """The filter as one trimmed line, or None when it is not acceptable: too long, control characters, or brackets
    that do not match (an unbalanced bracket could change the meaning of the query it is put into)."""
    if not isinstance(value, str):
        return None
    if any(ord(c) < 32 and c not in "\n\t" for c in value):
        return None
    text = " ".join(value.split())
    if len(text) > FILTER_MAX:
        return None
    depth = 0
    for char in text:
        depth += (char == "(") - (char == ")")
        if depth < 0:
            return None
    return text if depth == 0 else None


def check_reference(repo: object, path: object = None, label: object = None) -> dict | None:
    """One reference source {kind:'github', repo:'owner/name', path?, label?}, or None when it is not acceptable: the repo must be
    owner/name (a plain https://github.com/owner/name address is accepted), the path stays inside the repo (no '..', no
    address, no credentials), the label is short plain text."""
    if not isinstance(repo, str) or (path is not None and not isinstance(path, str)) or (label is not None and not isinstance(label, str)):
        return None
    name = repo.strip()
    lower = name.lower()
    if lower.startswith("https://github.com/"):
        name = "/".join(name[len("https://github.com/"):].split("/")[:2]).removesuffix(".git")
    elif "://" in name:
        return None
    if "@" in name or not _REPO.match(name) or any(part.strip(".") == "" for part in name.split("/")):
        return None
    folder = ""
    if path:
        folder = path.strip().strip("/")
        if (len(folder) > 200 or "://" in folder or any(c in folder for c in "@?#\\") or any(ord(c) < 32 for c in folder)
                or any(part in ("", ".", "..") for part in folder.split("/"))):
            return None
    text = " ".join(label.split())[:60] if isinstance(label, str) else ""
    if any(ord(c) < 32 for c in (label or "")):
        return None
    entry = {"kind": "github", "repo": name}
    if folder:
        entry["path"] = folder
    if text:
        entry["label"] = text
    return entry


def _reference_key(entry: dict) -> tuple[str, str]:
    return entry["repo"].lower(), entry.get("path", "")


def _references(raw: object) -> list[dict]:
    out, seen = [], set()
    for item in raw if isinstance(raw, list) else []:
        entry = check_reference(item.get("repo"), item.get("path"), item.get("label")) if isinstance(item, dict) and item.get("kind") == "github" else None
        if entry is not None and _reference_key(entry) not in seen:
            seen.add(_reference_key(entry))
            out.append(entry)
    return out[:REFERENCE_MAX]


def reference_allows(sources: list[dict], owner: str, repo: str) -> bool:
    """Is this repository one of the chosen reference sources (the folder is a hint for what to read, not enforced here)?"""
    return f"{owner}/{repo}".lower() in {s["repo"].lower() for s in sources}


def add_reference(agent_id: int, repo: object, path: object = None, label: object = None) -> tuple[dict | None, str | None]:
    """(settings, None) after adding; (None, reason) when it is not valid, is already listed or the list is full."""
    entry = check_reference(repo, path, label)
    if entry is None:
        return None, "That is not a valid source: use owner/name for the repository and a folder path without '..' or an address."
    current = load(agent_id)
    if _reference_key(entry) in {_reference_key(e) for e in current["reference_sources"]}:
        return None, "That source is already in the list."
    if len(current["reference_sources"]) >= REFERENCE_MAX:
        return None, f"The list is full ({REFERENCE_MAX} sources): remove one first."
    current["reference_sources"] = [*current["reference_sources"], entry]
    _write(agent_id, current)
    return current, None


def remove_reference(agent_id: int, repo: object, path: object = None) -> tuple[dict | None, str | None]:
    """(settings, None) after removing; (None, reason) when no such source is listed. With no path, every entry of that repo goes."""
    entry = check_reference(repo, path)
    if entry is None:
        return None, "That is not a valid source."
    current = load(agent_id)
    keep = [e for e in current["reference_sources"]
            if not (e["repo"].lower() == entry["repo"].lower() and (not path or e.get("path", "") == entry.get("path", "")))]
    if len(keep) == len(current["reference_sources"]):
        return None, "That source is not in the list."
    current["reference_sources"] = keep
    _write(agent_id, current)
    return current, None


def reference_text(sources: list[dict]) -> str:
    """The list in one line for a note or starter, for example 'acme/docs (folder help/), acme/faq'."""
    return ", ".join(s["repo"] + (f" (folder {s['path']}/)" if s.get("path") else "") for s in sources)


def _today() -> str:
    return datetime.now(UTC).date().isoformat()


def _count(value: object, default: int, low: int, high: int) -> int:
    return value if type(value) is int and low <= value <= high else default


SORT_STATES = ("running", "done", "unknown")
SORT_RUNNING_STALE_SECONDS = 2 * 3600   # a "running" mark this old was lost with a restart; it is not shown as running


def _reason(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())[:120]
    return text or None


def _time(value: object) -> str | None:
    try:
        return datetime.fromisoformat(value).isoformat() if isinstance(value, str) else None
    except ValueError:
        return None


def _last_sort(raw: object) -> dict | None:
    if not isinstance(raw, dict) or raw.get("state") not in SORT_STATES:
        return None
    requested, done = _count(raw.get("requested"), -1, 0, 10**6), _count(raw.get("sorted"), -1, 0, 10**6)
    try:
        at = datetime.fromisoformat(raw.get("at"))
    except (TypeError, ValueError):
        return None
    if requested < 0 or done < 0 or done > requested:
        return None
    state = raw["state"]
    if state == "running" and (datetime.now(UTC) - at).total_seconds() > SORT_RUNNING_STALE_SECONDS:
        state = "unknown"
    return {"state": state, "requested": requested, "sorted": done, "followup": raw.get("followup") is True, "at": at.isoformat(),
            "reason": _reason(raw.get("reason"))}


def load(agent_id: int) -> dict:
    """The agent's support settings; a missing or damaged file means defaults.

    {"filter", "ignored_senders", "auto_sort" (ON unless the owner chose otherwise: `auto_sort_chosen` is true once the
    owner set it, and only then is the saved value used; a file written before that key existed counts as not chosen),
    "auto_sort_cap" (threads per day), "auto_sort_used" (threads sorted automatically today, UTC), "auto_sync" (minutes
    between automatic syncs: 0 off (default), 15, 30, 60 or 240), "next_sync_at" (ISO time the scheduler planned the next
    automatic sync, or None), "auto_draft" (False unless the owner turned it on), "auto_draft_cap" and "auto_draft_used" (drafts per day, UTC),
    "suggest_replies" (on_sort (default) | on_open | off: when a suggested reply is prepared), "suggest_cap" and "suggest_used" (per day, UTC),
    "last_synced_at" (ISO time of the last ticket sync, or None), "last_sort"
    (the result of the latest sort run: state running|done|unknown, requested, sorted, followup, at, reason; or None),
    "reference_sources" (up to 10 {kind: github, repo: owner/name, path?, label?} the owner chose for reference questions),
    "chat_thread_id" (the agent's one queue-wide Tickets conversation, or None),
    "ticket_conversations" ([{ticket_id, thread_id, closed}]: each ticket's own conversation, support_ticket_threads.py) and
    "open_conversations" (how many of them are not closed)}."""
    try:
        raw = json.loads(_path(agent_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    text = check_filter(raw.get("filter")) if isinstance(raw.get("filter"), str) else ""
    senders = [x for x in raw.get("ignored_senders", []) if isinstance(x, str) and _ADDR.match(x)][:SENDERS_MAX]
    synced = _time(raw.get("last_synced_at"))
    chosen = raw.get("auto_sort_chosen") is True
    used_today = raw.get("auto_sort_day") == _today()
    conversations = support_ticket_threads.load(agent_id)
    return {"filter": text or "", "ignored_senders": sorted(set(senders)),
            "ticket_conversations": [{"ticket_id": t, "thread_id": e["thread_id"], "closed": e["closed"]} for t, e in sorted(conversations.items())],
            "open_conversations": sum(1 for e in conversations.values() if not e["closed"]),
            "auto_sort": raw.get("auto_sort") is True if chosen else True, "auto_sort_chosen": chosen,
            "auto_sync": raw["auto_sync"] if raw.get("auto_sync") in AUTO_SYNC_MINUTES and type(raw.get("auto_sync")) is int else 0,
            "next_sync_at": _time(raw.get("next_sync_at")),
            "auto_sort_cap": _cap(raw, "auto_sort_cap", AUTO_SORT_CAP_DEFAULT, AUTO_SORT_CAP_MAX),
            "auto_sort_used": _count(raw.get("auto_sort_used"), 0, 0, 10**6) if used_today else 0,
            "auto_draft": raw.get("auto_draft") is True,
            "auto_draft_cap": _count(raw.get("auto_draft_cap"), AUTO_DRAFT_CAP_DEFAULT, 1, AUTO_DRAFT_CAP_MAX),
            "auto_draft_used": _count(raw.get("auto_draft_used"), 0, 0, 10**6) if used_today else 0,
            # `on_sort` (also prepares suggestions for newly sorted tickets) unless the owner chose a mode: every save writes the
            # key, so only `suggest_chosen` tells a choice from the default.
            "suggest_replies": raw["suggest_replies"] if raw.get("suggest_chosen") is True and raw.get("suggest_replies") in SUGGEST_MODES else "on_sort",
            "suggest_chosen": raw.get("suggest_chosen") is True,
            "auto_sort_cap_chosen": raw.get("auto_sort_cap_chosen") is True, "suggest_cap_chosen": raw.get("suggest_cap_chosen") is True,
            "suggest_cap": _cap(raw, "suggest_cap", SUGGEST_CAP_DEFAULT, SUGGEST_CAP_MAX),
            "suggest_used": _count(raw.get("suggest_used"), 0, 0, 10**6) if used_today else 0,
            "reference_sources": _references(raw.get("reference_sources")),
            "last_synced_at": synced, "last_sort": _last_sort(raw.get("last_sort")),
            "chat_thread_id": raw["chat_thread_id"] if type(raw.get("chat_thread_id")) is int and raw["chat_thread_id"] > 0 else None}


def _cap(raw: dict, key: str, default: int, maximum: int) -> int:
    """A daily limit: the stored number only once the owner set it (`<key>_chosen`; every save writes the number, so it alone is not a choice)."""
    return _count(raw.get(key), default, 1, maximum) if raw.get(key + "_chosen") is True else default


def set_chat_thread(agent_id: int, thread_id: int | None) -> dict:
    """Remember the one 'Tickets' conversation of this agent (the chat box on the Tickets tab)."""
    current = load(agent_id)
    current["chat_thread_id"] = thread_id
    _write(agent_id, current)
    return current


def sync_query(base: str, filter_text: str) -> str:
    """The refresh query: the built-in query AND the owner's filter in brackets. Never replaces the built-in part."""
    return f"{base} ({filter_text})" if filter_text else base


def _write(agent_id: int, data: dict) -> None:
    home = agent_home(agent_id)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    stored = {**data, "auto_sort_day": _today()}   # `auto_sort_used` counts for this UTC day only
    fd, tmp = tempfile.mkstemp(dir=home, prefix=".support-settings-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(stored, handle)
        os.replace(tmp, _path(agent_id))
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def save(agent_id: int, *, filter: str | None = None, add_ignored: str | None = None, remove_ignored: str | None = None) -> dict:
    current = load(agent_id)
    if filter is not None:
        current["filter"] = filter
    senders = set(current["ignored_senders"])
    if add_ignored and _ADDR.match(add_ignored):
        senders.add(add_ignored)
    if remove_ignored:
        senders.discard(remove_ignored)
    current["ignored_senders"] = sorted(senders)[:SENDERS_MAX]
    _write(agent_id, current)
    return current


def set_auto_sort(agent_id: int, enabled: bool, cap: int | None = None) -> dict:
    """Turn automatic sorting on or off and optionally change the daily cap (1 to 500). Keeps today's count."""
    current = load(agent_id)
    current["auto_sort"], current["auto_sort_chosen"] = bool(enabled), True
    if cap is not None:
        current["auto_sort_cap"], current["auto_sort_cap_chosen"] = _count(cap, current["auto_sort_cap"], 1, AUTO_SORT_CAP_MAX), True
    _write(agent_id, current)
    return current


def set_auto_draft(agent_id: int, enabled: bool, cap: int | None = None) -> dict:
    """The owner's switch 'Save a draft reply when a new ticket closely matches a saved answer' (off by default) and its
    daily cap (1 to 100). Keeps today's count. The switch is the owner's approval for those drafts (support_autodraft.py)."""
    current = load(agent_id)
    current["auto_draft"] = bool(enabled)
    if cap is not None:
        current["auto_draft_cap"] = _count(cap, current["auto_draft_cap"], 1, AUTO_DRAFT_CAP_MAX)
    _write(agent_id, current)
    return current


def set_suggest_replies(agent_id: int, mode: str, cap: int | None = None) -> dict:
    """When a suggested reply is prepared (on_open | on_sort | off) and the daily cap (1 to 100). Keeps today's count."""
    if mode not in SUGGEST_MODES:
        raise ValueError("not an allowed mode")
    current = load(agent_id)
    current["suggest_replies"], current["suggest_chosen"] = mode, True
    if cap is not None:
        current["suggest_cap"], current["suggest_cap_chosen"] = _count(cap, current["suggest_cap"], 1, SUGGEST_CAP_MAX), True
    _write(agent_id, current)
    return current


def add_suggested(agent_id: int, count: int = 1) -> dict:
    """Count suggested replies the engine was asked to prepare today (counted when a run starts, so a failed run still counts)."""
    current = load(agent_id)
    current["suggest_used"] = current["suggest_used"] + max(0, count)
    _write(agent_id, current)
    return current


def add_auto_drafted(agent_id: int, count: int = 1) -> dict:
    """Count drafts saved by the automatic draft run today."""
    current = load(agent_id)
    current["auto_draft_used"] = current["auto_draft_used"] + max(0, count)
    _write(agent_id, current)
    return current


def set_auto_sync(agent_id: int, minutes: int) -> dict:
    """The owner's 'Sync automatically' choice: 0 (off), 15, 30, 60 or 240 minutes. Turning it off clears the planned time;
    changing it makes the scheduler plan again from now."""
    if minutes not in AUTO_SYNC_MINUTES or type(minutes) is not int:
        raise ValueError("not an allowed interval")
    current = load(agent_id)
    if current["auto_sync"] != minutes:
        current["auto_sync"], current["next_sync_at"] = minutes, None
        _write(agent_id, current)
    return current


def set_next_sync(agent_id: int, when: datetime | None) -> None:
    """The scheduler's planned time of the next automatic sync (None: none planned)."""
    current = load(agent_id)
    current["next_sync_at"] = when.isoformat() if when else None
    _write(agent_id, current)


def add_auto_sorted(agent_id: int, count: int) -> dict:
    """Count threads the worker was sent to sort by itself today."""
    current = load(agent_id)
    current["auto_sort_used"] = current["auto_sort_used"] + max(0, count)
    _write(agent_id, current)
    return current


def mark_synced(agent_id: int, when: datetime | None = None) -> None:
    current = load(agent_id)
    current["last_synced_at"] = (when or datetime.now(UTC)).isoformat()
    _write(agent_id, current)


def record_sort(agent_id: int, *, state: str, requested: int, sorted: int, followup: bool, thread_id: int | None = None,
                reason: str | None = None) -> dict:
    """Remember what the latest sort run did: how many of the `requested` tickets left review (`sorted`)."""
    current = load(agent_id)
    current["last_sort"] = {"state": state, "requested": max(0, requested), "sorted": max(0, min(sorted, requested)),
                            "followup": bool(followup), "at": datetime.now(UTC).isoformat(), "reason": _reason(reason)}
    _write(agent_id, current)
    return current
