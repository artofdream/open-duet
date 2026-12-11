"""The motion graphics tools for an agent with no container, as a stdio MCP server the engine starts for a turn.

The tools render on this machine with the owner's Chrome (host_motion.py). They are `motion_status`,
`motion_install`, `motion_render`, `motion_render_status` and `motion_read_playbook`: no shell and no
general file access. Every call needs a one-use permit written by the approval gate (grants.py);
install and render always put a card to the person (policy.py), the other three are read-only.

Line-delimited JSON-RPC 2.0 on stdin/stdout, standard library only. Started as

    python -m app.computers.host_motion_server --grants DIR --workspace DIR

This server runs only where the app may run host processes: the app never starts it when
HOST_EXECUTION_DISABLED is set, and every tool asks core/host_exec.py again.
"""

import argparse
import json
import sys
from pathlib import Path

from app.computers import grants, host_motion
from app.computers.mcp_server import NOT_APPROVED, PROTOCOL_VERSION, _schema, _text
from app.core import host_exec

PROJECT = {"type": "string", "minLength": 1, "maxLength": 1024}
TOOLS = [
    {"name": "motion_status", "description": "Say whether the motion graphics renderer is installed on this machine, and where the playbook folder is. Use that folder wherever the instructions say /opt/motion.",
     "inputSchema": _schema({}, []), "annotations": {"title": "Check the motion renderer", "readOnlyHint": True}},
    {"name": "motion_install", "description": "One-time setup of the motion graphics renderer on this machine (pinned HyperFrames and the playbook). Needs approval.",
     "inputSchema": _schema({}, []), "annotations": {"title": "Install the motion renderer", "destructiveHint": True, "openWorldHint": True}},
    {"name": "motion_render", "description": "Start rendering a HyperFrames project folder in the workspace to a video file in the workspace. Returns at once; poll motion_render_status. A time limit and a size cap apply.",
     "inputSchema": _schema({"project": PROJECT, "output": PROJECT,
                              "max_seconds": {"type": "integer", "minimum": 1, "maximum": 1800},
                              "max_mb": {"type": "integer", "minimum": 1, "maximum": 2000}}, ["project", "output"]),
     "annotations": {"title": "Render a motion graphics project", "destructiveHint": True}},
    {"name": "motion_render_status", "description": "Say whether the render started in a project folder is running or finished, and how it ended.",
     "inputSchema": _schema({"project": PROJECT}, ["project"]), "annotations": {"title": "Check a render", "readOnlyHint": True}},
    {"name": "motion_read_playbook", "description": "Read a text file from the playbook folder, for example SKILL.md or references/format.md.",
     "inputSchema": _schema({"path": PROJECT}, ["path"]), "annotations": {"title": "Read the motion playbook", "readOnlyHint": True}},
]
_BY_NAME = {tool["name"]: tool for tool in TOOLS}


def problem_with(name: str, arguments: dict) -> str | None:
    schema = _BY_NAME[name]["inputSchema"]
    for field in schema["required"]:
        if field not in arguments:
            return f"`{field}` is required."
    for field, value in arguments.items():
        spec = schema["properties"].get(field)
        if spec is None:
            return f"Unknown argument `{field}`."
        if spec["type"] == "string" and (not isinstance(value, str) or not spec.get("minLength", 0) <= len(value) <= spec.get("maxLength", 1024)):
            return f"`{field}` must be a string of 1 to {spec.get('maxLength', 1024)} characters."
        if spec["type"] == "integer" and (isinstance(value, bool) or not isinstance(value, int) or not spec["minimum"] <= value <= spec["maximum"]):
            return f"`{field}` must be a whole number from {spec['minimum']} to {spec['maximum']}."
    return None


class Server:
    def __init__(self, grants_dir: Path, workspace: Path, runner=None) -> None:
        self.grants_dir = grants_dir
        self.workspace = workspace
        self.kwargs = {"run": runner} if runner else {}

    def handle(self, message: dict) -> dict | None:
        method, msg_id, params = message.get("method"), message.get("id"), message.get("params") or {}
        if msg_id is None:
            return None
        try:
            if method == "initialize":
                result = {"protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
                          "capabilities": {"tools": {"listChanged": False}},
                          "serverInfo": {"name": "suparagent-motion", "version": "1"}}
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                result = self.call(params.get("name"), params.get("arguments") or {})
            else:
                return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"Unknown method: {method}"}}
        except Exception as exc:  # noqa: BLE001  (a tool failure must not end the server)
            result = _text(f"The motion tool failed: {exc}", error=True)
        return {"jsonrpc": "2.0", "id": msg_id, "result": result}

    def call(self, name: object, arguments: object) -> dict:
        if not isinstance(name, str) or name not in _BY_NAME:
            return _text("Unknown motion tool.", error=True)
        if not isinstance(arguments, dict):
            return _text("Tool arguments must be an object.", error=True)
        problem = problem_with(name, arguments)
        if problem:
            return _text(problem, error=True)
        if not grants.consume(self.grants_dir, name, arguments):
            return _text(NOT_APPROVED, error=True)
        try:
            host_exec.ensure_allowed("a motion graphics render")
            return _text(self.run(name, arguments))
        except (host_motion.MotionError, host_exec.HostExecutionDisabled) as exc:
            return _text(str(exc), error=True)

    def run(self, name: str, a: dict) -> str:
        if name == "motion_status":
            return json.dumps(host_motion.status(), indent=2)
        if name == "motion_install":
            return host_motion.install(**self.kwargs)
        if name == "motion_render":
            return host_motion.start_render(self.workspace, a["project"], a["output"], a.get("max_seconds", 600), a.get("max_mb", 200), **self.kwargs)
        if name == "motion_render_status":
            return host_motion.render_status(self.workspace, a["project"])
        return host_motion.read_playbook(a["path"])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="suparagent-motion-mcp")
    parser.add_argument("--grants", required=True)
    parser.add_argument("--workspace", required=True)
    options = parser.parse_args(argv)
    if not Path(options.workspace).is_dir():
        sys.stderr.write("invalid motion connection: workspace is not a folder\n")
        return 2
    server = Server(Path(options.grants), Path(options.workspace))
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        else:
            reply = server.handle(message) if isinstance(message, dict) else None
        if reply is not None:
            sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
