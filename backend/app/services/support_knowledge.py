"""`support_knowledge_save`: the agent proposes ONE standard answer for the shared knowledge base, written from a reply the owner
used or a ticket they resolved, and it is saved only after the owner said yes.

The knowledge base is written by the owner alone (knowledge_base.py); an agent only reads. This is the one door that lets the
agent add an entry, and it is narrow on purpose:

  * the first call saves nothing: it checks the text and records a PREVIEW (a digest of title and body, and the turn that made it);
  * a second call with `confirm: true` saves only when the same title and body were previewed in an EARLIER turn, that is, after the
    owner had a chance to answer. Confirming in the same turn as the preview is refused, so the agent cannot say yes for the owner;
  * the text must not hold personal data: no email address, phone number, ticket or order number, and no name or address of a
    customer of this agent's tickets (`personal_data`); anything that looks like a secret is refused by the knowledge base itself;
  * the entry is readable by THIS agent only (the owner can share it on the Knowledge page) and the knowledge base's own limits apply;
  * a receipt makes it undoable (support_ticket_undo deletes it again while its text is unchanged).

The pending preview is a small JSON file in the agent's folder (like support-receipts.json); a damaged or missing file means no preview."""
import hashlib
import json
import os
import re
import tempfile
from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from app.db.models import KnowledgeEntry, SupportTicket
from app.services import knowledge_base, support_ticket_receipts as receipts
from app.services.agent_memory import agent_home
from app.services.shadow_report import address_of

FILE = "support-knowledge-pending.json"
PENDING_HOURS = 72
_EMAIL = re.compile(r"[\w.+'-]+@[\w-]+(?:\.[\w-]+)+")
_PHONE = re.compile(r"(?<![\w/.-])\+?\d[\d ()\-.]{7,}\d(?![\w/.-])")
_HASH_NUMBER = re.compile(r"#\s?[A-Za-z0-9-]*\d[A-Za-z0-9-]*")
_REFERENCE = re.compile(r"\b(?:ticket|order|invoice|case|reference|ref|receipt|tracking)\s*(?:no\.?|number|id)?\s*[:#]?\s*[A-Za-z0-9-]*\d[A-Za-z0-9-]*", re.I)


def _norm(text: str) -> str:
    return " ".join(text.split())


def digest(title: str, body: str) -> str:
    return hashlib.sha256(f"{_norm(title).lower()}\n{_norm(body)}".encode("utf-8")).hexdigest()[:20]


def _path(agent_id: int):
    return agent_home(agent_id) / FILE


def _load(agent_id: int) -> dict | None:
    try:
        raw = json.loads(_path(agent_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return raw if isinstance(raw, dict) and isinstance(raw.get("digest"), str) and type(raw.get("turn_id")) is int else None


def _store(agent_id: int, data: dict) -> None:
    home = agent_home(agent_id)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=home, prefix=".support-knowledge-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle)
        os.replace(tmp, _path(agent_id))
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def personal_data(text: str, customers: list[str]) -> str | None:
    """What in `text` is personal, in words ('an email address'), or None. `customers` are the sender lines of the agent's tickets."""
    if _EMAIL.search(text):
        return "an email address"
    if _PHONE.search(text):
        return "a phone number"
    if _HASH_NUMBER.search(text) or _REFERENCE.search(text):
        return "a ticket, order or reference number"
    lowered = text.lower()
    for line in customers:
        address = address_of(line)
        if address and address.lower() in lowered:
            return "a customer's email address"
        name = _norm(re.sub(r"<[^>]*>", "", line or "")).strip(" \"'").lower()
        if len(name) >= 5 and " " in name and re.search(rf"(?<!\w){re.escape(name)}(?!\w)", lowered):
            return "a customer's name"
    return None


async def _customers(db, owner_id: str, agent_id: int) -> list[str]:
    rows = (await db.execute(select(SupportTicket.customer).where(SupportTicket.agent_id == agent_id, SupportTicket.owner_id == owner_id)
                             .limit(1000))).scalars()
    return sorted({c for c in rows if c})


def _now() -> datetime:
    return datetime.now(UTC)


async def save(db, owner_id: str, agent, args: dict, *, turn_id: int | None) -> dict:
    """The tool. `args`: title, body, optional confirm (already checked by support_ticket_tools.clean_arguments)."""
    try:
        title, body = knowledge_base._clean(args["title"], args["body"])
    except knowledge_base.KnowledgeError as exc:
        return {"error": exc.message, "code": exc.code}
    if len(body) > 1500:
        return {"error": "A standard answer is at most 1500 characters. Shorten it.", "code": "body_too_long"}
    found = personal_data(f"{title}\n{body}", await _customers(db, owner_id, agent.id))
    if found:
        return {"error": f"The text contains {found}. A standard answer is general: rewrite it without any personal detail and try again.",
                "code": "personal_data"}
    visible = await knowledge_base.visible_to(db, owner_id, agent.id)
    if any(_norm(e.title).lower() == _norm(title).lower() or digest(e.title, e.body) == digest(title, body) for e in visible):
        return {"error": "A knowledge entry on this already exists. Do not offer it again.", "code": "already_saved"}
    mine = digest(title, body)
    if args.get("confirm") is not True:
        _store(agent.id, {"digest": mine, "turn_id": turn_id if turn_id is not None else -1, "at": _now().isoformat()})
        return {"needs_confirmation": True, "preview": {"title": title, "body": body, "readable_by": "this agent only"},
                "instruction": "Show this to the owner in plain words and ask whether to save it as a standard answer. Save nothing yet. "
                               "Only after the owner says yes in a LATER message, call support_knowledge_save again with the same title "
                               "and body and confirm true. If they do not say yes, do nothing."}
    pending = _load(agent.id)
    try:
        fresh = datetime.fromisoformat(pending["at"]) > _now() - timedelta(hours=PENDING_HOURS)
    except (TypeError, ValueError, KeyError):
        fresh = False
    if pending is None or pending["digest"] != mine or not fresh:
        return {"error": "This text was not previewed to the owner first. Call without confirm, show the preview and wait for their yes.",
                "code": "not_previewed"}
    if turn_id is not None and pending["turn_id"] == turn_id:
        return {"error": "The owner has not answered yet: they must say yes in a message after the preview. End your turn and wait.",
                "code": "needs_owner_answer"}
    try:
        entry = await knowledge_base.create(db, owner_id, title=title, body=body, all_agents=False, agent_ids=[agent.id])
    except knowledge_base.KnowledgeError as exc:
        return {"error": exc.message, "code": exc.code}
    try:
        _path(agent.id).unlink(missing_ok=True)
    except OSError:
        pass
    text = f"Saved the standard answer \"{title}\" in the knowledge base (entry {entry['id']}, readable by this agent only)"
    receipt = receipts.add(agent.id, {"at": _now().isoformat(), "by": "agent", "turn_id": turn_id, "kind": "knowledge", "text": text,
                                      "undoable": True, "entry_id": entry["id"], "entry_sha": digest(title, body), "changes": []})
    return {"saved": True, "entry_id": entry["id"], "receipt_id": receipt,
            "text": f"{text}. Receipt {receipt}: undo with support_ticket_undo (receipt_id {receipt}). The owner can share it with other agents on the Knowledge page."}


async def undo(db, owner_id: str, agent, receipt: dict, by: str) -> dict:
    """Take a saved standard answer out again, unless the owner edited it since."""
    entry = await db.get(KnowledgeEntry, receipt.get("entry_id"), populate_existing=True) if type(receipt.get("entry_id")) is int else None
    if entry is None or entry.owner_id != owner_id:
        return {"restored": 0, "skipped": [{"id": receipt.get("entry_id"), "reason": "not available"}]}
    if digest(entry.title, entry.body) != receipt.get("entry_sha"):
        return {"restored": 0, "skipped": [{"id": entry.id, "reason": "edited since"}]}
    await knowledge_base.delete_entry(db, owner_id, entry.id)
    receipts.mark_undone(agent.id, receipt["id"], _now().isoformat(), by)
    return {"restored": 1, "skipped": [], "removed_entry": entry.id}
