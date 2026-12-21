"""Small stdio MCP server exposing the person's shared Chrome tabs as chrome_* tools (BL-184)."""

import argparse
import json
import os
import sys
import time
from pathlib import Path
from uuid import uuid4


def _schema(properties: dict, required: tuple[str, ...] = ()) -> dict:
    return {"type": "object", "properties": properties, "required": list(required), "additionalProperties": False}


def _string(limit: int = 2000, **extra) -> dict:
    return {"type": "string", "maxLength": limit, **extra}


_TARGET = {
    "type": "object",
    "properties": {
        "ref": _string(80),
        "selector": _string(1000),
        "text": _string(500),
        "x": {"type": "number"},
        "y": {"type": "number"},
    },
    "additionalProperties": False,
}

TOOLS = [
    {
        "name": "chrome_tabs",
        "description": "List the tabs the person is currently sharing from their own Chrome browser.",
        "inputSchema": _schema({}),
    },
    {
        "name": "chrome_open",
        "description": "Open a URL in a new tab in the person's shared Chrome (http/https only; asks site approval).",
        "inputSchema": _schema({"url": _string(2048)}, ("url",)),
    },
    {
        "name": "chrome_navigate",
        "description": "Navigate a shared Chrome tab to a URL or back/forward/reload.",
        "inputSchema": _schema(
            {
                "tab_id": _string(120),
                "url": _string(2048),
                "direction": _string(20, enum=["back", "forward", "reload"]),
            },
            ("tab_id",),
        ),
    },
    {
        "name": "chrome_snapshot",
        "description": "Read the structured element snapshot and visible text of a shared Chrome tab.",
        "inputSchema": _schema({"tab_id": _string(120)}, ("tab_id",)),
    },
    {
        "name": "chrome_screenshot",
        "description": "Capture a JPEG screenshot of a shared Chrome tab.",
        "inputSchema": _schema({"tab_id": _string(120)}, ("tab_id",)),
    },
    {
        "name": "chrome_click",
        "description": "Click an element in a shared Chrome tab by snapshot ref, selector, text, or x/y point.",
        "inputSchema": _schema(
            {"tab_id": _string(120), "target": _TARGET, "snapshot": {"type": "boolean"}},
            ("tab_id", "target"),
        ),
    },
    {
        "name": "chrome_type",
        "description": "Type text into an element in a shared Chrome tab. Never pass passwords or card numbers.",
        "inputSchema": _schema(
            {
                "tab_id": _string(120),
                "target": _TARGET,
                "text": _string(10000),
                "snapshot": {"type": "boolean"},
            },
            ("tab_id", "target", "text"),
        ),
    },
    {
        "name": "chrome_press",
        "description": "Press a key in a shared Chrome tab (e.g. Enter, Tab, Escape).",
        "inputSchema": _schema(
            {"tab_id": _string(120), "key": _string(80), "target": _TARGET, "snapshot": {"type": "boolean"}},
            ("tab_id", "key"),
        ),
    },
    {
        "name": "chrome_scroll",
        "description": "Scroll a shared Chrome tab by delta_x/delta_y pixels.",
        "inputSchema": _schema(
            {
                "tab_id": _string(120),
                "delta_x": {"type": "integer", "minimum": -50000, "maximum": 50000},
                "delta_y": {"type": "integer", "minimum": -50000, "maximum": 50000},
                "snapshot": {"type": "boolean"},
            },
            ("tab_id",),
        ),
    },
    {
        "name": "chrome_wait_for",
        "description": "Wait for text to appear or for a short delay in a shared Chrome tab.",
        "inputSchema": _schema(
            {
                "tab_id": _string(120),
                "text": _string(500),
                "timeout_ms": {"type": "integer", "minimum": 100, "maximum": 30000},
            },
            ("tab_id",),
        ),
    },
    {
        "name": "chrome_close_tab",
        "description": "Close a shared Chrome tab that was opened or managed in this session.",
        "inputSchema": _schema({"tab_id": _string(120)}, ("tab_id",)),
    },
]


class Server:
    def __init__(self, mailbox):
        self.mailbox = Path(mailbox)

    def call(self, name, arguments):
        if name not in {t["name"] for t in TOOLS} or not isinstance(arguments, dict):
            return {"error": "Unknown Chrome tool or invalid arguments."}
        token = uuid4().hex
        path = self.mailbox / f"req-{token}.json"
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps({"name": name, "arguments": arguments}), encoding="utf-8")
        os.replace(temporary, path)
        response = self.mailbox / f"resp-{token}.json"
        deadline = time.monotonic() + 125
        while time.monotonic() < deadline:
            if response.exists():
                result = json.loads(response.read_text(encoding="utf-8"))
                response.unlink(missing_ok=True)
                return result
            time.sleep(0.05)
        return {"error": "The Chrome command timed out."}

    def handle(self, message):
        method, identifier = message.get("method"), message.get("id")
        if identifier is None:
            return None
        if method == "initialize":
            result = {
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "chrome", "version": "1"},
            }
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            params = message.get("params") or {}
            body = self.call(params.get("name"), params.get("arguments") or {})
            content: list[dict] = []
            text = body.get("text") if isinstance(body.get("text"), str) else json.dumps(body, ensure_ascii=False)
            content.append({"type": "text", "text": text})
            if isinstance(body.get("image"), str) and body["image"]:
                content.append({"type": "image", "data": body["image"], "mimeType": "image/jpeg"})
            result = {"content": content, "isError": bool(body.get("error"))}
        else:
            return {"jsonrpc": "2.0", "id": identifier, "error": {"code": -32601, "message": "Unknown method"}}
        return {"jsonrpc": "2.0", "id": identifier, "result": result}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mailbox", required=True)
    server = Server(parser.parse_args().mailbox)
    for line in sys.stdin:
        try:
            if len(line) > 1_500_000:
                continue
            result = server.handle(json.loads(line))
            if result is not None:
                print(json.dumps(result), flush=True)
        except (ValueError, OSError, TypeError):
            continue


if __name__ == "__main__":
    main()
