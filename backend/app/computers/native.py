"""Desktop-only native connection. Electron owns the driver and all host input.

The launch capability never reaches an engine. Each turn receives a separate
capability, revoked on release; Electron also consumes the existing one-use
approval before forwarding any tool. No environment variable activates this.
"""
import asyncio
import http.client
import json
import os
import re
import secrets
import shutil
import sys
from pathlib import Path

from app.computers import grants
from app.computers.local_browser_egress import check_url
from app.computers.policy import NATIVE_INPUT, NATIVE_READ
from app.computers.provider import McpLaunch
from app.desktop import profile

_NATIVE_TOOL_NAMES = frozenset(
    tool.removeprefix("mcp__computer__") for tool in (NATIVE_READ | NATIVE_INPUT)
)


def match_acp_native_tool(*, title: str | None = None, kind: str | None = None) -> str | None:
    """Return `native_<name>` when an ACP tool call targets the native computer MCP server."""
    if kind == "execute" or not isinstance(title, str):
        return None
    text = title.strip()
    if not text or len(text) > 200:
        return None
    for prefix in ("mcp__computer__", "computer/"):
        if text.startswith(prefix):
            candidate = text[len(prefix):]
            return candidate if candidate in _NATIVE_TOOL_NAMES else None
    if text in _NATIVE_TOOL_NAMES:
        return text
    match = re.match(r"^(native_[a-z_]+)\s*\(([^)]*)\)$", text, re.IGNORECASE)
    if match and "computer" in match.group(2).lower():
        candidate = match.group(1).lower()
        return candidate if candidate in _NATIVE_TOOL_NAMES else None
    return None


def refused_native_urls(tool: str, value: dict | None) -> str | None:
    """Why a native `launch_app` must not open its `urls`, or None. Same egress rules as the browser:
    http(s) only, no credentials, nothing on this machine, a private network or a metadata address."""
    if tool.removeprefix("mcp__computer__") != "native_launch_app" or not isinstance(value, dict):
        return None
    urls = value.get("urls")
    if urls is None:
        return None
    if not isinstance(urls, list):
        return "launch_app urls must be a list of web addresses."
    for url in urls:
        reason = check_url(url) if isinstance(url, str) else "That address is not valid."
        if reason:
            return f"{str(url)[:80]}: {reason}"
    return None


def fetch_epoch(grants_dir: Path) -> int:
    """Read the turn's native connection descriptor and return the current driver epoch."""
    connection = json.loads((grants_dir / "connection.json").read_text(encoding="utf-8"))
    epoch = request(connection, {"method": "epoch"})
    return int(epoch["generation"])


def write_computer_permit(
    target,
    tool: str,
    tool_input: dict,
    native_epoch: int | None = None,
) -> bool:
    """Issue the one-use grant file for an approved `mcp__computer__*` call."""
    if target is None or not tool.startswith("mcp__computer__"):
        return True
    name = tool[len("mcp__computer__"):]
    if refused_native_urls(tool, tool_input):
        return False  # never issue a one-use grant for an address the browser would refuse
    file = grants.issue(target.grants_dir, name, tool_input)
    if getattr(target, "provider", None) == "native":
        if native_epoch is None:
            file.unlink(missing_ok=True)
            return False
        file.write_text(
            json.dumps({"generation": native_epoch, "tool": name, "arguments": tool_input}),
            encoding="utf-8",
        )
    return True


_SAFE_LOG_KEYS = frozenset({
    "pid",
    "window_id",
    "x",
    "y",
    "from_x",
    "from_y",
    "to_x",
    "to_y",
    "direction",
    "button",
    "count",
    "app",
    "name",
    "bundle_id",
    "aumid",
    "creates_new_application_instance",
    "start_minimized",
    "urls",
})


def durable_input(tool: str, value: dict) -> dict:
    if tool.startswith("mcp__computer__native_") and isinstance(value, dict):
        # Tool arguments may contain typed secrets or accessibility labels.
        return {key: (item if key in _SAFE_LOG_KEYS else "[redacted]") for key, item in value.items()}
    return value


def summarize_native_action(tool: str, value: dict | None = None) -> str:
    """Short platform-neutral summary shown on approval cards and timeline rows."""
    action = tool.removeprefix("mcp__computer__native_")
    if action == "launch_app" and isinstance(value, dict):
        target = value.get("name") or value.get("bundle_id") or value.get("aumid")
        urls = [str(u)[:120] for u in value["urls"][:10]] if isinstance(value.get("urls"), list) else []
        opening = f" opening {', '.join(urls)}" if urls else ""
        if isinstance(target, str) and target.strip():
            return f"launch app {target.strip()[:80]}{opening} on this computer"
        if urls:
            return f"open {', '.join(urls)} on this computer"
    return action.replace("_", " ") + " on this computer"


def request(connection: dict, body: dict) -> dict:
    conn = http.client.HTTPConnection("127.0.0.1", connection["port"], timeout=25)
    try:
        conn.request("POST", "/", json.dumps(body), {"Authorization": "Bearer " + connection["token"], "Content-Type": "application/json"})
        response = conn.getresponse()
        data = response.read(16 * 1024 * 1024 + 1)
        if response.status != 200 or len(data) > 16 * 1024 * 1024:
            raise RuntimeError("Native desktop unavailable or action refused. Check permissions and control in the desktop app.")
        result = json.loads(data)
        if not isinstance(result, dict):
            raise RuntimeError("Native desktop returned an invalid response.")
        return result
    finally:
        conn.close()


async def selected(agent_id: int | None) -> bool:
    desktop = profile.current()
    if agent_id is None or desktop is None or desktop.native_control is None:
        return False
    try:
        result = await asyncio.to_thread(request, desktop.native_control, {"method": "selected", "agent": agent_id})
        return result["selected"] is True
    except Exception:
        # An unavailable bridge must never silently select Docker or host tools.
        from app.computers.service import ComputerUnavailable
        raise ComputerUnavailable("The native desktop service is disconnected. Restart the desktop app.") from None


async def attach(agent_id: int, turn_id: int, root: Path):
    from app.computers.service import ComputerUnavailable, TurnComputer

    desktop = profile.current()
    folder = grants.private_dir((root / "grants" / f"native-{turn_id}-{secrets.token_hex(8)}").resolve())
    try:
        result = await asyncio.to_thread(request, desktop.native_control, {"method": "acquire", "agent": agent_id, "turn": turn_id, "grants": str(folder)})
        connection = {"port": desktop.native_control["port"], "token": result["capability"]}
        file = folder / "connection.json"
        fd = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(connection, stream)
        tail = ["--connection", str(file)]
        if getattr(sys, "frozen", False):
            launch = McpLaunch(sys.executable, ["--native-mcp", *tail])
        else:
            launch = McpLaunch(sys.executable, ["-m", "app.computers.native", *tail], {"PYTHONPATH": str(Path(__file__).resolve().parents[2]), "PYTHONDONTWRITEBYTECODE": "1"})
        return TurnComputer(computer_id=-agent_id, name="This computer", image="native", provider="native", kind="native", launch=launch, grants_dir=folder)
    except Exception:
        # An interrupted acquire could already own the desktop.
        try:
            await asyncio.to_thread(request, desktop.native_control, {"method": "release", "agent": agent_id, "turn": turn_id})
        except Exception:
            pass
        shutil.rmtree(folder, ignore_errors=True)
        raise ComputerUnavailable("Native desktop unavailable. Check permissions, security settings, or another active agent in the desktop app.") from None


async def release(binding, turn_id: int) -> None:
    desktop = profile.current()
    try:
        if desktop and desktop.native_control:
            await asyncio.to_thread(request, desktop.native_control, {"method": "release", "agent": -binding.computer_id, "turn": turn_id})
    finally:
        shutil.rmtree(binding.grants_dir, ignore_errors=True)


def main(argv=None):
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--connection", type=Path, required=True)
    connection = json.loads(parser.parse_args(argv).connection.read_text())
    for line in sys.stdin:
        message = None
        try:
            message = json.loads(line)
            if not isinstance(message, dict) or "id" not in message:
                continue
            method, params = message.get("method"), message.get("params") or {}
            if method == "initialize":
                result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "suparagent-native", "version": "1"}}
            elif method == "ping":
                result = {}
            elif method == "tools/list":
                result = request(connection, {"method": method})
            elif method == "tools/call":
                result = request(connection, {"method": method, "name": params.get("name"), "arguments": params.get("arguments", {})})
            else:
                raise RuntimeError("Unknown native method.")
        except Exception:
            result = {"isError": True, "content": [{"type": "text", "text": "Native desktop unavailable or call refused. No action was retried. Check permissions, control and approvals in the desktop app."}]}
        if isinstance(message, dict) and "id" in message:
            print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
