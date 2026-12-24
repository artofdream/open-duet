"""Per-agent ticket links kept beside the ticket table, so no database change is needed.

  aliases   the same email seen in a second Gmail account: "account|thread" -> the id of the ONE ticket that stands for it;
  snippets  up to SNIPPET_MAX characters of the latest customer message of a ticket (from mail a sync already fetched).

Kept in a small JSON file in the agent's own folder (like support-settings.json) and gone with the agent. A damaged or
missing file means no links: a duplicate may then appear, never a lost ticket."""
import json
import os
import tempfile

from app.services.agent_memory import agent_home

FILE = "support-links.json"
SNIPPET_MAX = 200
SNIPPETS_KEPT = 3000


def _path(agent_id: int):
    return agent_home(agent_id) / FILE


def key(account: str, thread_id: str) -> str:
    return f"{account}|{thread_id}"


def load(agent_id: int) -> dict:
    """{"aliases": {key: ticket id}, "snippets": {ticket id (str): text}}; defaults when the file is missing or damaged."""
    try:
        raw = json.loads(_path(agent_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    aliases = raw.get("aliases") if isinstance(raw.get("aliases"), dict) else {}
    snippets = raw.get("snippets") if isinstance(raw.get("snippets"), dict) else {}
    return {"aliases": {k: v for k, v in aliases.items() if isinstance(k, str) and type(v) is int},
            "snippets": {k: v for k, v in snippets.items() if isinstance(k, str) and isinstance(v, str)}}


def save(agent_id: int, links: dict) -> None:
    snippets = dict(list(links["snippets"].items())[-SNIPPETS_KEPT:])
    home = agent_home(agent_id)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=home, prefix=".support-links-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"aliases": links["aliases"], "snippets": snippets}, handle)
        os.replace(tmp, _path(agent_id))
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def aliases_of(links: dict, ticket_id: int) -> list[tuple[str, str]]:
    """The (account, thread id) pairs that are aliases of this ticket."""
    out = []
    for k, target in links["aliases"].items():
        if target == ticket_id and "|" in k:
            account, thread = k.split("|", 1)
            out.append((account, thread))
    return out


def ticket_for(links: dict, account: str, thread_id: str) -> int | None:
    return links["aliases"].get(key(account, thread_id))


def snippet_of(links: dict, ticket_id: int) -> str | None:
    return links["snippets"].get(str(ticket_id))
