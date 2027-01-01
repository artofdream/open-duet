"""Receipts for ticket changes made through the chat tools (support_ticket_update), so each can be undone.

Kept in a small JSON file in the agent's own folder (like support-settings.json), so no database change is needed and the
receipts go with the agent. Only the latest RECEIPTS_KEPT are kept. A damaged or missing file means no receipts: an undo
then says there is nothing to undo, it never guesses.

A receipt: {"id", "at", "by", "turn_id", "kind" (fields | ignore_sender | merge_duplicates | draft: a Gmail draft saved, never undoable, `draft_id`, `body_sha`, `knowledge_id`, `by` "auto" for an automatic draft | knowledge: a standard answer saved, undoable by deleting the entry, `entry_id`, `entry_sha`), "text", "undoable", "undone_at",
"undone_by", "sender", "sender_added", "changes": [{"ticket_id", "subject", "old": {...}, "new": {...}}]} where `old` and `new`
are the ticket's status, summary, summary_by, priority, priority_reason and the times that go with them."""
import json
import os
import tempfile
from uuid import uuid4

from app.services.agent_memory import agent_home

FILE = "support-receipts.json"
RECEIPTS_KEPT = 40
KINDS = ("fields", "ignore_sender", "merge_duplicates", "draft", "knowledge")


def _path(agent_id: int):
    return agent_home(agent_id) / FILE


def load(agent_id: int) -> list[dict]:
    try:
        raw = json.loads(_path(agent_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = raw.get("receipts") if isinstance(raw, dict) else None
    return [r for r in items if isinstance(r, dict) and isinstance(r.get("id"), str) and r.get("kind") in KINDS
            and isinstance(r.get("changes"), list)] if isinstance(items, list) else []


def _write(agent_id: int, receipts: list[dict]) -> None:
    home = agent_home(agent_id)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=home, prefix=".support-receipts-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"receipts": receipts[-RECEIPTS_KEPT:]}, handle)
        os.replace(tmp, _path(agent_id))
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def add(agent_id: int, receipt: dict) -> str:
    """Store a receipt and return its id."""
    receipt = {**receipt, "id": uuid4().hex[:10], "undone_at": None, "undone_by": None}
    _write(agent_id, load(agent_id) + [receipt])
    return receipt["id"]


def find(agent_id: int, receipt_id: str) -> dict | None:
    return next((r for r in load(agent_id) if r["id"] == receipt_id), None)


def mark_undone(agent_id: int, receipt_id: str, at: str, by: str) -> None:
    receipts = load(agent_id)
    for r in receipts:
        if r["id"] == receipt_id:
            r["undone_at"], r["undone_by"] = at, by
    _write(agent_id, receipts)


def public(receipt: dict) -> dict:
    """What the screen and the agent see of a receipt: no stored ticket values."""
    return {"id": receipt["id"], "at": receipt.get("at"), "by": receipt.get("by"), "text": str(receipt.get("text") or "")[:300],
            "tickets": len(receipt["changes"]), "undoable": receipt.get("undoable") is True and not receipt.get("undone_at"),
            "undone": bool(receipt.get("undone_at")), "kind": receipt.get("kind"),
            "ticket_ids": sorted({c["ticket_id"] for c in receipt["changes"] if isinstance(c, dict) and isinstance(c.get("ticket_id"), int)})[:50]}
