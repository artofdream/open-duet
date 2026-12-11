"""A small stdio MCP server giving a turn three tools to come back to this conversation later:
`check_back`, `list_check_backs` and `cancel_check_back` (BL-181).

It never touches the database or the agent's files. Each call is a request file in the turn's private mailbox
folder; the backend (app/services/checkback_bridge.py) validates it, saves or cancels the check-back and writes the
reply beside it. The same transport as the pages tools (app/pages_mcp_server.py).
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path
from uuid import uuid4


def _schema(properties, required=()):
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


TOOLS = [
    {
        "name": "check_back",
        "description": (
            "Come back to this conversation later, by yourself, with a note to yourself. Use it when something you "
            "need will only be ready later (a build, a reply, a result). Give a time with in_minutes or at (one of "
            "them). At that time this conversation gets a turn with your note; nobody is watching it, and anything "
            "that needs permission still waits for an Allow and is denied if nobody answers. The person sees a card "
            "and can cancel it."
        ),
        "inputSchema": _schema({
            "note": {"type": "string", "maxLength": 500, "description": "What to check or do when you come back."},
            "in_minutes": {"type": "integer", "minimum": 1, "maximum": 10080,
                           "description": "Minutes from now (1 to 10080, which is 7 days)."},
            "at": {"type": "string", "maxLength": 40,
                   "description": "An ISO 8601 date and time with an offset, for example 2026-12-03T09:00:00+01:00. "
                                  "Without an offset it means UTC."},
        }, ("note",)),
    },
    {
        "name": "list_check_backs",
        "description": "List the check-backs still waiting in this conversation, with their ids and times.",
        "inputSchema": _schema({}),
    },
    {
        "name": "cancel_check_back",
        "description": "Cancel a check-back that is still waiting in this conversation, using the id check_back or list_check_backs gave you.",
        "inputSchema": _schema({"id": {"type": "string", "maxLength": 64}}, ("id",)),
    },
]


class Server:
    def __init__(self, mailbox):
        self.mailbox = Path(mailbox)

    def call(self, name, arguments):
        if name not in {t["name"] for t in TOOLS} or not isinstance(arguments, dict):
            return {"error": "Unknown tool or invalid arguments."}
        token = uuid4().hex
        path = self.mailbox / f"req-{token}.json"
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps({"name": name, "arguments": arguments}), encoding="utf-8")
        os.replace(temporary, path)
        response = self.mailbox / f"resp-{token}.json"
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if response.exists():
                result = json.loads(response.read_text(encoding="utf-8"))
                response.unlink(missing_ok=True)
                return result
            time.sleep(0.05)
        return {"error": "The check-back request timed out."}

    def handle(self, message):
        method, identifier = message.get("method"), message.get("id")
        if identifier is None:
            return None
        if method == "initialize":
            result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                      "serverInfo": {"name": "checkback", "version": "1"}}
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            params = message.get("params") or {}
            body = self.call(params.get("name"), params.get("arguments") or {})
            text = body.get("text") if isinstance(body.get("text"), str) else json.dumps(body, ensure_ascii=False)
            result = {"content": [{"type": "text", "text": text}], "isError": bool(body.get("error"))}
        else:
            return {"jsonrpc": "2.0", "id": identifier, "error": {"code": -32601, "message": "Unknown method"}}
        return {"jsonrpc": "2.0", "id": identifier, "result": result}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mailbox", required=True)
    server = Server(parser.parse_args().mailbox)
    for line in sys.stdin:
        try:
            if len(line) > 400000:
                continue
            result = server.handle(json.loads(line))
            if result is not None:
                print(json.dumps(result), flush=True)
        except (ValueError, OSError, TypeError):
            continue


if __name__ == "__main__":
    main()
