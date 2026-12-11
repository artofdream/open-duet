"""The stdio MCP server the agent CLI launches inside the sandbox as its `data` server.

It exposes the same five tools with the same schemas and instructions as the local `app.data_mcp_server`, but a tool
call is not run here: it becomes a protocol Request in the daemon's mailbox and the shim waits for the Response. The
shim holds no database, so any number of CLI processes (a turn, a resumed turn, a sub-agent) can run side by side
while one daemon owns the DuckDB files.

Result shape matches what `DataBridge` hands the local server, so the model sees the same text: a successful call's
dict as JSON, a failed call as `isError` with the one-line message (`error["text"]`, else `code: message`).
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import IO

from app.data_mcp_server import DataMcpServer
from app.services.data_remote_protocol import (
    DAEMON_STALE_SECONDS,
    ENV_MAILBOX,
    Request,
    Response,
    new_request_id,
)
from app.services.data_types import DATA_TOOL_NAMES

POLL_FIRST_SECONDS = 0.02
POLL_MAX_SECONDS = 0.25
CANCEL_GRACE_SECONDS = 2.0


class ProtocolMcpServer(DataMcpServer):
    def __init__(self, mailbox: str | Path, agent_id: int, *, timeout: float = 180.0) -> None:
        super().__init__(mailbox)
        self.agent_id = int(agent_id)
        self.timeout = timeout
        self.req_dir = self.mailbox / "req"
        self.res_dir = self.mailbox / "res"

    def _daemon_alive(self) -> bool:
        try:
            age = time.time() - (self.mailbox / "daemon.json").stat().st_mtime
        except OSError:
            return False
        return age <= DAEMON_STALE_SECONDS * 3

    def _send(self, request: Request) -> None:
        self.req_dir.mkdir(parents=True, exist_ok=True)
        path = self.req_dir / f"{request.id}.json"
        tmp = self.req_dir / f"{request.id}.tmp"
        tmp.write_text(request.to_json(), encoding="utf-8")
        os.replace(tmp, path)

    def _await(self, request_id: str, deadline: float) -> Response | None:
        response = self.res_dir / f"{request_id}.json"
        pause = POLL_FIRST_SECONDS
        while time.monotonic() < deadline:
            if response.exists():
                try:
                    parsed = Response.from_json(response.read_text(encoding="utf-8"))
                except (OSError, ValueError, KeyError):
                    time.sleep(pause)  # renamed into place a moment ago; read again
                    continue
                response.unlink(missing_ok=True)
                return parsed
            time.sleep(pause)
            pause = min(POLL_MAX_SECONDS, pause * 1.5)
        return None

    def call(self, name: str | None, arguments: object) -> dict:
        if name not in DATA_TOOL_NAMES or not isinstance(arguments, dict):
            return {"error": "Unknown tool or invalid arguments."}
        if not self._daemon_alive():
            return {"error": "The Data helper is not running in this sandbox. Try again in a moment."}
        request = Request(id=new_request_id(), op=name, agent_id=self.agent_id, args=arguments, timeout_ms=int(self.timeout * 1000))
        try:
            self._send(request)
        except OSError as exc:
            return {"error": f"The Data tool request could not be sent: {exc}"}
        # The daemon enforces timeout_ms itself and answers; wait a little longer so its answer wins the race.
        response = self._await(request.id, time.monotonic() + self.timeout + 10)
        if response is None:
            self._cancel(request.id)
            return {"error": "The Data tool request timed out."}
        if response.ok:
            return response.result if isinstance(response.result, dict) else {"result": response.result}
        error = response.error or {}
        return {"error": str(error.get("text") or f"{error.get('code', 'error')}: {error.get('message', 'The Data call failed.')}")}

    def _cancel(self, request_id: str) -> None:
        """Best effort: ask the daemon to stop the work for a request nobody is waiting for any more."""
        try:
            self._send(Request(id=new_request_id(), op="cancel", agent_id=self.agent_id, args={"request_id": request_id}))
        except OSError:
            pass


def serve(mailbox: str | Path, agent_id: int, *, timeout: float = 180.0, stdin: IO[str] | None = None, stdout: IO[str] | None = None) -> int:
    server = ProtocolMcpServer(mailbox, agent_id, timeout=timeout)
    source, sink = stdin or sys.stdin, stdout or sys.stdout
    for raw in source:
        line = raw.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(message, dict):
            continue
        reply = server.handle(message)
        if reply is not None:
            sink.write(json.dumps(reply, ensure_ascii=False) + "\n")
            sink.flush()
    return 0


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--mailbox", default=os.environ.get(ENV_MAILBOX))
    parser.add_argument("--agent-id", type=int, required=True)
    parser.add_argument("--timeout", type=float, default=180.0)
    args = parser.parse_args()
    if not args.mailbox:
        parser.error(f"--mailbox or ${ENV_MAILBOX} is required")
    return serve(args.mailbox, args.agent_id, timeout=args.timeout)


if __name__ == "__main__":
    raise SystemExit(main())
