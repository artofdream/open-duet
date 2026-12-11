"""Wire protocol between the control plane and the data helper that runs inside an account's Boat sandbox.

A hosted server keeps no DuckDB files of its own. Each account has one Boat sandbox, and a small daemon in it
(`app/sandbox_data/`) holds every agent's `data.duckdb` open, because DuckDB lets only one process write a file.
The control plane talks to the daemon through a mailbox folder on the box:

    <MAILBOX>/req/<id>.json    written by the control plane (BoatBoxes.write_file)
    <MAILBOX>/res/<id>.json    written by the daemon, read back by the control plane (BoatBoxes.read_file)
    <MAILBOX>/daemon.json      {"pid": int, "version": str, "started_at": float}; rewritten every few seconds

A request is written to a temp name and renamed so the daemon never reads half a file; the daemon does the same
for responses. Ids are random hex, one request per file. This module holds only the shared vocabulary so the
helper, the adapter and the hosted backend agree. Nothing here imports the data engine.
"""

from __future__ import annotations

import json
import re
import secrets
from dataclasses import dataclass
from typing import Any

PROTOCOL_VERSION = 1

# Every path below is RELATIVE to the box's base directory: the directory a Boat command runs in (cwd ".") and
# the directory `write_file`/`read_file` resolve relative paths against. boat_adapter writes its prompt files the
# same way and creates WORK_DIR there, so this module is the one source of truth for where things live on the box.
# The bootstrap resolves the base once (`pwd`) and hands absolute paths to the processes it starts
# (boat_data_bootstrap.HelperPaths); the helper itself only ever sees absolute paths, through the env below.
WORK_DIR = "suparagent-work"
MAILBOX = f"{WORK_DIR}/.suparagent-data"
REQ_DIR = f"{MAILBOX}/req"
RES_DIR = f"{MAILBOX}/res"
# {"pid": int, "version": str, "started_at": float}. `version` is the bundle's version (sandbox_data.bundle.Bundle.version),
# so a changed helper is replaced. The file is rewritten every HEARTBEAT_SECONDS, so its mtime on the box is the
# heartbeat: freshness is judged from the box's own clock (`date` and `stat` on the box), never the control plane's.
DAEMON_FILE = f"{MAILBOX}/daemon.json"
HELPER_DIR = f"{WORK_DIR}/.suparagent-helper"
# A venv under the box's base folder: the image is Ubuntu 24.04 (PEP 668), so `pip install --user` is refused there.
VENV_DIR = ".suparagent-venv"
BUNDLE_FILE = f"{HELPER_DIR}/data-helper.pyz"
MCP_CONFIG_FILE = f"{HELPER_DIR}/mcp-data.json"
DAEMON_LOG_FILE = f"{HELPER_DIR}/daemon.log"
AGENTS_DIR = f"{WORK_DIR}/agents"
HEARTBEAT_SECONDS = 5
DAEMON_STALE_SECONDS = 20
MAX_REQUEST_BYTES = 8 * 1024 * 1024
MAX_RESPONSE_BYTES = 8 * 1024 * 1024

# Environment the bundle's `daemon` and `mcp` subcommands read. Values are absolute paths on the box (and the agent id
# for `mcp`, which addresses exactly one agent's database).
ENV_MAILBOX = "SUPARAGENT_DATA_MAILBOX"
ENV_AGENTS_DIR = "SUPARAGENT_DATA_AGENTS_DIR"
ENV_AGENT_ID = "SUPARAGENT_DATA_AGENT_ID"

# What a request can ask for. The first group are the agent's tools (same names and arguments as
# data_tools); the second are the Data tab's calls (same as AgentDatabase methods).
TOOL_OPS = ("data_load", "data_describe", "data_sql", "data_show", "data_export")
PANEL_OPS = (
    "list_tables", "describe", "stats", "histogram", "page", "run", "resolve_table",
    "import_csv", "import_file", "export", "cancel", "drop_result", "delete_agent", "ping",
    # Added by the hosted backend (data_remote.py): the sheet (cards) lives in the box next to data.duckdb, so the
    # Data tab reads and edits it through these. Shapes are documented in data_remote.py.
    "sheet", "card_patch", "card_delete", "card_image",
    # Reconcile: the control plane sends the ids of the agents that still exist; the helper moves any other agent's
    # folder to a trash folder (purged after a week). This is what catches a delete made while the sandbox was down.
    "retain_agents",
)
OPS = frozenset(TOOL_OPS + PANEL_OPS)

_ID_RE = re.compile(r"^[0-9a-f]{16,32}$")


def new_request_id() -> str:
    return secrets.token_hex(12)


def valid_request_id(value: object) -> bool:
    return isinstance(value, str) and _ID_RE.match(value) is not None


def request_path(request_id: str) -> str:
    return f"{REQ_DIR}/{request_id}.json"


def response_path(request_id: str) -> str:
    return f"{RES_DIR}/{request_id}.json"


@dataclass
class Request:
    id: str
    op: str
    agent_id: int
    args: dict[str, Any]
    timeout_ms: int = 60_000

    def to_json(self) -> str:
        return json.dumps(
            {"v": PROTOCOL_VERSION, "id": self.id, "op": self.op, "agent_id": int(self.agent_id),
             "args": self.args, "timeout_ms": int(self.timeout_ms)},
            separators=(",", ":"),
        )

    @staticmethod
    def from_json(text: str) -> "Request":
        data = json.loads(text)
        if not isinstance(data, dict) or data.get("v") != PROTOCOL_VERSION:
            raise ValueError("unsupported protocol version")
        rid, op = data.get("id"), data.get("op")
        if not valid_request_id(rid) or op not in OPS:
            raise ValueError("bad request")
        args = data.get("args")
        return Request(
            id=rid, op=op, agent_id=int(data["agent_id"]),
            args=args if isinstance(args, dict) else {},
            timeout_ms=max(1000, min(int(data.get("timeout_ms") or 60_000), 600_000)),
        )


@dataclass
class Response:
    id: str
    ok: bool
    result: Any = None
    # A DataFailure serialised as `DataFailure.to_dict()` plus its `code`, so the control plane re-raises the same error.
    error: dict[str, Any] | None = None

    def to_json(self) -> str:
        return json.dumps({"v": PROTOCOL_VERSION, "id": self.id, "ok": self.ok, "result": self.result,
                           "error": self.error}, separators=(",", ":"), default=str)

    @staticmethod
    def from_json(text: str) -> "Response":
        data = json.loads(text)
        return Response(id=str(data["id"]), ok=bool(data["ok"]), result=data.get("result"), error=data.get("error"))
