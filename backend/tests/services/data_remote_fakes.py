"""A fake Boat sandbox for the hosted Data workspace tests.

`FakeBoxes` keeps a real folder as the box's disk and runs the few shell commands data_remote.py sends (`mv`, `rm`,
`cat parts | base64 -d`) with `sh`, so the mailbox protocol is exercised end to end. When a request file is moved
into the request folder, the `responder` plays the helper and writes the reply file. `StubHelper` is a small
in-memory stand-in for the real helper (app/sandbox_data), with the argument and result shapes documented in
data_remote.py.
"""

from __future__ import annotations

import base64
import csv
import io
import shlex
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

from app.services import data_remote_protocol as protocol
from app.services.boat_adapter import SandboxUnavailable


def point_protocol_at(root: Path, monkeypatch) -> Path:
    """Make the protocol's box-relative paths absolute folders under `root`, so `sh` commands work on them."""
    mailbox = root / "mailbox"
    for name, value in {
        "MAILBOX": str(mailbox),
        "REQ_DIR": str(mailbox / "req"),
        "RES_DIR": str(mailbox / "res"),
        "DAEMON_FILE": str(mailbox / "daemon.json"),
    }.items():
        monkeypatch.setattr(protocol, name, value)
    return mailbox


class FakeBoxes:
    def __init__(self, responder: Callable[[protocol.Request], protocol.Response] | None = None) -> None:
        self.responder = responder
        self.ensure_calls = 0
        self.resumes = 0
        self.stopped = False
        self.down = False
        self.fail_writes = 0
        self.silent = False
        self.writes: list[str] = []
        self.commands: list[str] = []
        self.requests: list[protocol.Request] = []

    async def ensure_box(self, user_id: str) -> str:
        self.ensure_calls += 1
        if self.down:
            raise SandboxUnavailable("boat is down")
        if self.stopped:
            self.stopped = False
            self.resumes += 1
        return "box-1"

    async def write_file(self, box_id: str, path: str, content: str) -> None:
        if self.fail_writes > 0:
            self.fail_writes -= 1
            self.stopped = True  # the box went away between calls; the next ensure_box resumes it
            raise SandboxUnavailable("sandbox is stopped")
        self.writes.append(path)
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    async def read_file(self, box_id: str, path: str) -> str | None:
        target = Path(path)
        return target.read_text(encoding="utf-8") if target.exists() else None

    async def run(self, box_id: str, command: str, timeout_seconds: int) -> tuple[int, str]:
        self.commands.append(command)
        done = subprocess.run(["sh", "-c", command], capture_output=True, text=True, timeout=60)
        if done.returncode == 0:
            self._maybe_respond(command)
        return done.returncode, (done.stdout or "") + (done.stderr or "")

    def _maybe_respond(self, command: str) -> None:
        parts = shlex.split(command)
        if len(parts) != 4 or parts[:2] != ["mv", "-f"] or self.responder is None or self.silent:
            return
        dest = Path(parts[3])
        if dest.parent != Path(protocol.REQ_DIR) or dest.suffix != ".json":
            return
        request = protocol.Request.from_json(dest.read_text(encoding="utf-8"))
        self.requests.append(request)
        response = self.responder(request)
        out = Path(protocol.response_path(request.id))
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(response.to_json(), encoding="utf-8")


async def no_bootstrap(boxes: Any, box_id: str) -> None:
    return None


async def no_sleep(seconds: float) -> None:
    return None


def ok(request: protocol.Request, result: Any) -> protocol.Response:
    return protocol.Response(id=request.id, ok=True, result=result)


def fail(request: protocol.Request, code: str, message: str, **extra: Any) -> protocol.Response:
    return protocol.Response(id=request.id, ok=False, error={"code": code, "message": message, **extra})


class StubHelper:
    """Enough of the helper for the control plane's calls: tables from imported CSV text, cards, pages, exports."""

    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, str]]] = {}
        self.cards: list[dict[str, Any]] = []
        self.deleted_agents: list[int] = []
        self.retained: list[int] | None = None

    def _tables(self) -> list[dict[str, Any]]:
        return [{"name": name, "rowCount": len(rows), "columns": [{"name": c, "type": "TEXT"} for c in (rows[0] if rows else {})]}
                for name, rows in self.tables.items()]

    def _sheet(self) -> dict[str, Any]:
        return {"cards": list(self.cards)}

    def __call__(self, request: protocol.Request) -> protocol.Response:
        args = request.args
        op = request.op
        if op == "ping":
            return ok(request, {"ok": True})
        if op == "retain_agents":
            self.retained = list(args["agent_ids"])
            return ok(request, {"moved": [], "purged": 0})
        if op == "sheet":
            return ok(request, {"agent_id": request.agent_id, "sheet": self._sheet()})
        if op == "list_tables":
            return ok(request, {"agent_id": request.agent_id, "sheet": self._sheet(), "tables": self._tables()})
        if op == "import_file":
            path = Path(args["path"])
            assert path.is_absolute() or str(path).startswith(str(protocol.MAILBOX))
            raw = path.read_bytes().decode("utf-8")
            rows = list(csv.DictReader(io.StringIO(raw)))
            name = args.get("name") or Path(args["filename"]).stem
            self.tables[name] = rows
            return ok(request, {"name": name, "rowCount": len(rows), "sheet": self._sheet(), "tables": self._tables()})
        if op == "run":
            sql = args.get("sql") or ""
            if "boom" in sql:
                return fail(request, "sql_error", "Parser Error: syntax error", sql=sql, line=1, hint="check the SQL")
            card = {"id": f"c_{len(self.cards) + 1}", "title": args.get("title") or "Query", "sql": sql, "status": "ready", "pinned": False}
            self.cards.append(card)
            return ok(request, {"card": card, "sheet": self._sheet(), "result": {"id": card["id"], "rowCount": 1}})
        if op == "page":
            table = args.get("table")
            if table and table not in self.tables:
                return fail(request, "table_not_found", f"No table named {table}.")
            rows = self.tables.get(table or "", [])
            start = int(args.get("offset") or 0)
            return ok(request, {"rows": rows[start:start + int(args.get("limit") or 1024)], "total": len(rows)})
        if op == "stats":
            return ok(request, {"table": args["table"], "rowCount": len(self.tables.get(args["table"], []))})
        if op == "histogram":
            return ok(request, {"table": args["table"], "column": args["column"], "bins": args["bins"]})
        if op == "export":
            body = "a,b\n1,2\n"
            assert args.get("inline") is True
            return ok(request, {"path": "exports/out.csv", "filename": "out.csv", "content_b64": base64.b64encode(body.encode()).decode()})
        if op == "card_image":
            if args.get("format") == "svg":
                return ok(request, {"format": "svg", "svg": "<svg/>"})
            return ok(request, {"format": "png", "content_b64": base64.b64encode(b"\x89PNG-fake").decode()})
        if op == "cancel":
            return ok(request, {"cancelled": [], "card": next((c for c in self.cards if c["id"] == args["cardId"]), None), "sheet": self._sheet()})
        if op == "card_patch":
            card = next((c for c in self.cards if c["id"] == args["card_id"]), None)
            if card is None:
                return fail(request, "card_not_found", f"No card {args['card_id']} on the sheet.")
            card.update(args["patch"])
            return ok(request, {"card": card, "sheet": self._sheet()})
        if op == "card_delete":
            before = len(self.cards)
            self.cards = [c for c in self.cards if c["id"] != args["card_id"]]
            if len(self.cards) == before:
                return fail(request, "card_not_found", f"No card {args['card_id']} on the sheet.")
            return ok(request, {"ok": True, "sheet": self._sheet()})
        if op == "delete_agent":
            self.deleted_agents.append(request.agent_id)
            return ok(request, {"ok": True})
        return fail(request, "invalid_input", f"unsupported op {op}")
