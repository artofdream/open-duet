"""Suggested inputs for a workflow draft: values the person typed that a step used word for word.

A value qualifies only if it is a quoted text, a URL or a file name in the person's own request AND appears
unchanged in the input of a step. Nothing here decides: the draft offers them, the person ticks the ones that
should become blanks, and only then are they replaced by `{{name}}` in the saved steps. The value used now is
kept as the example. Words, numbers and anything the agent composed are never offered, because guessing wrong
would either leak a value into every later run or break the steps.

All text here has already been through secret redaction; a candidate that was redacted is never offered.
"""

import re

PLACEHOLDER = "{{%s}}"
NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
RESERVED = frozenset({"workspace"})
MIN_CHARS, MAX_CHARS = 3, 200
MAX_OFFERED = 8

_QUOTED = re.compile(r'"([^"\n]{2,200})"|“([^”\n]{2,200})”|`([^`\n]{2,200})`|(?<![\w])\'([^\'\n]{3,200})\'(?!\w)')
_URL = re.compile(r"https?://[^\s\"'<>`)\]]+")
_FILE = re.compile(r"(?<![\w/\\.:@-])[A-Za-z0-9_][\w.-]*\.[A-Za-z][A-Za-z0-9]{1,5}(?![\w@])")
_BASE = {"text": "value", "url": "url", "file": "file"}


def _candidates(request: str) -> list[tuple[str, str]]:
    """(kind, value) in order of first appearance in the request, without repeats."""
    found: list[tuple[int, str, str]] = []
    for m in _URL.finditer(request):
        found.append((m.start(), "url", m.group(0).rstrip(".,;:!?")))
    for m in _QUOTED.finditer(request):
        value = next(g for g in m.groups() if g is not None)
        found.append((m.start(), "text", value))
    urls = [v for _, k, v in found if k == "url"]
    for m in _FILE.finditer(request):
        value = m.group(0).rstrip(".")
        if not any(value in url for url in urls):
            found.append((m.start(), "file", value))
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    for _, kind, value in sorted(found, key=lambda f: f[0]):
        value = value.strip()
        if value in seen or not (MIN_CHARS <= len(value) <= MAX_CHARS) or "[redacted]" in value:
            continue
        seen.add(value)
        out.append((kind, value))
    return out


def _strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from _strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from _strings(v)


def steps_using(value: str, steps: list[dict]) -> list[int]:
    """The `index` of every step whose input holds `value` unchanged."""
    return [s["index"] for s in steps if any(value in text for text in _strings(s.get("input")))]


def offer(request: str, steps: list[dict]) -> list[dict]:
    """Inputs worth offering for these steps: `{id, kind, example, label, steps}`."""
    offered: list[dict] = []
    used: dict[str, int] = {}
    for kind, value in _candidates(request):
        where = steps_using(value, steps)
        if not where:
            continue
        base = _BASE[kind]
        used[base] = used.get(base, 0) + 1
        label = base if used[base] == 1 else f"{base}_{used[base]}"
        offered.append({"id": f"in{len(offered) + 1}", "kind": kind, "example": value, "label": label, "steps": where})
        if len(offered) >= MAX_OFFERED:
            break
    return offered


def check_names(chosen: list[dict]) -> str | None:
    """Why these input names cannot be used, or None."""
    names = [c["name"] for c in chosen]
    if any(not NAME_RE.match(n) or n in RESERVED for n in names):
        return "An input name uses lowercase letters, digits and underscores, starts with a letter, and is up to 32 characters."
    if len(set(names)) != len(names):
        return "Two inputs have the same name."
    return None


def _replace(value, old: str, new: str):
    if isinstance(value, str):
        return value.replace(old, new)
    if isinstance(value, dict):
        return {k: _replace(v, old, new) for k, v in value.items()}
    if isinstance(value, list):
        return [_replace(v, old, new) for v in value]
    return value


def apply(steps: list[dict], offered: list[dict], chosen: list[dict]) -> tuple[list[dict], list[dict]]:
    """The steps with each chosen value replaced by `{{name}}`, and the saved input list
    `[{name, kind, example}]`. `chosen` is `[{id, name}]`; every id must have been offered."""
    by_id = {o["id"]: o for o in offered}
    picks = []
    for choice in chosen:
        item = by_id.get(choice["id"])
        if item is None:
            raise ValueError("invalid_inputs")
        picks.append((item, choice["name"]))
    # Longest value first, so a URL is replaced whole before a file name inside it is looked at.
    out = steps
    for item, name in sorted(picks, key=lambda p: len(p[0]["example"]), reverse=True):
        token = PLACEHOLDER % name
        out = [dict(s, input=_replace(s.get("input"), item["example"], token), summary=s["summary"].replace(item["example"], token))
               for s in out]
    saved = [{"name": name, "kind": item["kind"], "example": item["example"]} for item, name in picks]
    return out, saved
