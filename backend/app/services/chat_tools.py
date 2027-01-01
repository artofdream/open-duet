"""The tools of the chat-completions engines (openai_chat_adapter.py).

A command-line engine brings its own tools. A chat endpoint only asks for a
call, so this module runs it: the app's own MCP servers (the same launches
every other engine mounts) and a small set of workspace tools. The workspace
tools carry Claude's names and arguments (Read, Write, Edit, Glob, Grep,
Bash), so approval modes, saved rules and the safety floor apply unchanged.

Nothing here decides whether a call may run. The adapter asks the approval
gate first.
"""

import asyncio
import fnmatch
import json
import os
import re
import signal
from pathlib import Path
from uuid import uuid4

from app.core import app_settings, engine_processes, host_exec
from app.core.config import settings
from app.core.engine_env import engine_environment
from app.core.logging import get_logger

logger = get_logger(__name__)

MCP_START_SECONDS = 20
MCP_CALL_SECONDS = 600
MCP_LINE_LIMIT = 16_000_000
SHELL_SECONDS = 120
MAX_RESULT_CHARS = 30_000
MAX_FILE_BYTES = 2_000_000
MAX_MATCHES = 200
MAX_WALKED_FILES = 5_000
MAX_NAME_CHARS = 64
# A model chooses the command, so no credential of this server's reaches it.
SECRET_NAME = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL", re.IGNORECASE)
_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def clip(text: str) -> str:
    if len(text) <= MAX_RESULT_CHARS:
        return text
    return text[:MAX_RESULT_CHARS] + "\n[cut: the result was longer]"


def child_env(extra: dict | None = None) -> dict[str, str]:
    env = {k: v for k, v in engine_environment().items() if not SECRET_NAME.search(k)}
    env.update(extra or {})
    return engine_processes.mark(env)


def _kill(proc) -> None:
    if proc.returncode is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass


class McpServer:
    """One stdio MCP server, one JSON-RPC message per line."""

    def __init__(self, name: str, launch) -> None:
        self.name = name
        self.launch = launch
        self.proc = None
        self._next_id = 0

    async def start(self) -> list[dict]:
        self.proc = await asyncio.create_subprocess_exec(
            str(self.launch.command), *[str(a) for a in self.launch.args],
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            env=child_env(dict(getattr(self.launch, "env", None) or {})),
            limit=MCP_LINE_LIMIT, start_new_session=os.name == "posix",
        )
        engine_processes.record(self.proc.pid, str(self.launch.command))
        await self.request("initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "suparagent", "version": "1"},
        }, MCP_START_SECONDS)
        await self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        tools = (await self.request("tools/list", {}, MCP_START_SECONDS)).get("tools")
        return [t for t in tools or [] if isinstance(t, dict) and isinstance(t.get("name"), str)]

    async def _send(self, message: dict) -> None:
        self.proc.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"))
        await self.proc.stdin.drain()

    async def request(self, method: str, params: dict, timeout: float) -> dict:
        self._next_id += 1
        identifier = self._next_id
        await self._send({"jsonrpc": "2.0", "id": identifier, "method": method, "params": params})

        async def answer() -> dict:
            while True:
                line = await self.proc.stdout.readline()
                if not line:
                    raise RuntimeError(f"The {self.name} tool server stopped.")
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if isinstance(message, dict) and message.get("id") == identifier and "method" not in message:
                    if "error" in message:
                        raise RuntimeError(str((message["error"] or {}).get("message") or "Tool error."))
                    return message.get("result") or {}

        return await asyncio.wait_for(answer(), timeout)

    async def call(self, tool: str, arguments: dict) -> tuple[str, bool]:
        result = await self.request("tools/call", {"name": tool, "arguments": arguments}, MCP_CALL_SECONDS)
        parts = [
            block["text"] if block.get("type") == "text" and isinstance(block.get("text"), str)
            else f"[{block.get('type', 'content')} this engine cannot read]"
            for block in result.get("content") or [] if isinstance(block, dict)
        ]
        return clip("\n".join(parts)), not result.get("isError")

    async def close(self) -> None:
        if self.proc is None:
            return
        _kill(self.proc)
        try:
            await asyncio.wait_for(self.proc.wait(), 5)
        except (asyncio.TimeoutError, TimeoutError):
            pass
        engine_processes.forget(self.proc.pid)


def _spec(name: str, description: str, properties: dict, required: list[str]) -> dict:
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": properties, "required": required},
    }}


_TEXT = {"type": "string"}
READ_ONLY = frozenset({"Read", "Glob", "Grep"})
WORKSPACE_SPECS = [
    _spec("Read", "Read a text file.", {"file_path": _TEXT}, ["file_path"]),
    _spec("Write", "Create or replace a text file.", {"file_path": _TEXT, "content": _TEXT}, ["file_path", "content"]),
    _spec("Edit", "Replace text that occurs exactly once in a file.",
          {"file_path": _TEXT, "old_string": _TEXT, "new_string": _TEXT}, ["file_path", "old_string", "new_string"]),
    _spec("Glob", "List files matching a pattern such as **/*.py.", {"pattern": _TEXT, "path": _TEXT}, ["pattern"]),
    _spec("Grep", "Search file contents with a regular expression.", {"pattern": _TEXT, "path": _TEXT}, ["pattern"]),
    _spec("Bash", "Run a shell command in the workspace.", {"command": _TEXT}, ["command"]),
]


def host_tools_allowed(ctx) -> bool:
    """Whether this turn may touch files and the shell of this machine. An
    operator's turn sandbox cannot box in-process file access, so it turns
    these off."""
    return bool(
        ctx.workspace is not None and ctx.computer is None
        and app_settings.get("LOCAL_TOOLS_ENABLED") and not host_exec.disabled()
        and not settings.TURN_SANDBOX_ENABLED
        and not (ctx.draft_only or ctx.media_review_only or ctx.no_tools or ctx.tickets_only)
    )


def _walk(root: Path):
    if root.is_file():
        yield root
        return
    seen = 0
    for folder, folders, files in os.walk(root):
        folders[:] = sorted(d for d in folders if d not in {".git", "node_modules", ".venv", "__pycache__"})
        for name in sorted(files):
            seen += 1
            if seen > MAX_WALKED_FILES:
                return
            path = Path(folder) / name
            # A link may point outside the folder the person was asked about.
            if not path.is_symlink():
                yield path


def _text_of(path: Path) -> str:
    if path.stat().st_size > MAX_FILE_BYTES:
        raise ValueError("The file is too large for this tool.")
    return path.read_text(encoding="utf-8")


def _file_tool(workspace: Path, name: str, args: dict) -> str:
    def resolve(value) -> Path:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("A path is required.")
        path = Path(value).expanduser()
        return path if path.is_absolute() else workspace / path

    if name == "Read":
        return _text_of(resolve(args.get("file_path")))
    if name == "Write":
        path, content = resolve(args.get("file_path")), args.get("content")
        if not isinstance(content, str):
            raise ValueError("content must be text.")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        return f"Wrote {path}."
    if name == "Edit":
        path, old, new = resolve(args.get("file_path")), args.get("old_string"), args.get("new_string")
        if not isinstance(old, str) or not old or not isinstance(new, str):
            raise ValueError("old_string and new_string must be text.")
        text = _text_of(path)
        if text.count(old) != 1:
            raise ValueError(f"old_string occurs {text.count(old)} times; it must occur exactly once.")
        path.write_text(text.replace(old, new, 1), encoding="utf-8")
        return f"Edited {path}."
    root, pattern = resolve(args.get("path") or "."), args.get("pattern")
    if not isinstance(pattern, str) or not pattern:
        raise ValueError("pattern is required.")
    found: list[str] = []
    expression = re.compile(pattern) if name == "Grep" else None
    for path in _walk(root):
        relative = path.relative_to(root).as_posix() if path != root else path.name
        if name == "Glob":
            if fnmatch.fnmatch(relative, pattern) or (pattern.startswith("**/") and fnmatch.fnmatch(relative, pattern[3:])):
                found.append(relative)
        else:
            try:
                lines = _text_of(path).splitlines()
            except (OSError, ValueError, UnicodeDecodeError):
                continue
            found.extend(f"{relative}:{n}: {line[:300]}" for n, line in enumerate(lines, 1) if expression.search(line))
        if len(found) >= MAX_MATCHES:
            break
    return "\n".join(found[:MAX_MATCHES]) or "No matches."


async def _shell(workspace: Path, args: dict) -> tuple[str, bool]:
    command = args.get("command")
    if not isinstance(command, str) or not command.strip():
        return "command is required.", False
    host_exec.ensure_allowed("a shell command")
    proc = await asyncio.create_subprocess_shell(
        command, cwd=str(workspace), env=child_env(),
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        start_new_session=os.name == "posix",
    )
    engine_processes.record(proc.pid, "sh")
    output = bytearray()

    async def collect() -> None:
        while chunk := await proc.stdout.read(65_536):
            output.extend(chunk[: max(0, MAX_RESULT_CHARS * 4 - len(output))])
        await proc.wait()

    timed_out = False
    try:
        await asyncio.wait_for(collect(), SHELL_SECONDS)
    except (asyncio.TimeoutError, TimeoutError):
        timed_out = True
    finally:
        _kill(proc)
        engine_processes.forget(proc.pid)
    text = clip(output.decode("utf-8", errors="replace"))
    if timed_out:
        return f"{text}\n[stopped after {SHELL_SECONDS} seconds]", False
    return (text or "(no output)") + (f"\n[exit code {proc.returncode}]" if proc.returncode else ""), proc.returncode == 0


class Toolbox:
    """The tools offered to one turn."""

    def __init__(self) -> None:
        self.specs: list[dict] = []
        self._routes: dict[str, tuple] = {}
        self._servers: list[McpServer] = []
        self.workspace: Path | None = None

    def __contains__(self, name) -> bool:
        return name in self._routes

    async def open(self, ctx, servers: dict) -> None:
        if host_tools_allowed(ctx):
            self.workspace = Path(ctx.workspace)
            for spec in WORKSPACE_SPECS:
                name = spec["function"]["name"]
                if ctx.approval_mode == "plan" and name not in READ_ONLY:
                    continue
                self.specs.append(spec)
                self._routes[name] = (None, name)
        if host_exec.disabled():
            return  # no process may start on this server
        for server_name, launch in servers.items():
            server = McpServer(server_name, launch)
            self._servers.append(server)
            try:
                tools = await server.start()
            except Exception as exc:  # noqa: BLE001  (one broken server must not end the turn)
                logger.warning("a tool server did not start", server=server_name, reason=type(exc).__name__)
                continue
            for tool in tools:
                name = f"mcp__{server_name}__{tool['name']}"
                if len(name) > MAX_NAME_CHARS or not _NAME.match(name):
                    continue
                self.specs.append({"type": "function", "function": {
                    "name": name, "description": str(tool.get("description") or "")[:1024],
                    "parameters": tool.get("inputSchema") or {"type": "object", "properties": {}},
                }})
                self._routes[name] = (server, tool["name"])

    def absolute(self, name: str, arguments: dict) -> dict:
        """A workspace tool's paths, made absolute from the workspace. The
        approval policy and the person must judge the file that will really be
        used, not the same text read from this server's own folder."""
        route = self._routes.get(name)
        if route is None or route[0] is not None or name == "Bash":
            return arguments
        key = "path" if name in ("Glob", "Grep") else "file_path"
        value = arguments.get(key) or ("." if key == "path" else None)
        if not isinstance(value, str):
            return arguments
        path = Path(value).expanduser()
        return {**arguments, key: str((path if path.is_absolute() else self.workspace / path).resolve())}

    async def call(self, name: str, arguments: dict) -> tuple[str, bool]:
        server, tool = self._routes[name]
        try:
            if server is not None:
                return await server.call(tool, arguments)
            if tool == "Bash":
                return await _shell(self.workspace, arguments)
            return clip(await asyncio.to_thread(_file_tool, self.workspace, tool, arguments)), True
        except (OSError, ValueError, RuntimeError, UnicodeDecodeError, re.error, asyncio.TimeoutError) as exc:
            return f"{type(exc).__name__}: {exc}"[:500], False

    async def close(self) -> None:
        for server in self._servers:
            await server.close()


# A tool call a local model wrote as text: Qwen through Ollama and llama.cpp
# without its template do this. Only calls that end the reply and name an
# offered tool count, so a reply that quotes a call stays a reply.
_TAGGED = re.compile(r"(?:<tool_call>\s*\{.*?\}\s*</tool_call>\s*)+$", re.DOTALL)
_ONE_TAGGED = re.compile(r"<tool_call>\s*(\{.*?\})\s*</tool_call>", re.DOTALL)


def text_tool_calls(reply: str, offered) -> tuple[list[dict], str]:
    """(calls, the text before them)."""
    text = reply.rsplit("</think>", 1)[-1].strip()
    tagged = _TAGGED.search(text)
    if tagged:
        bodies, said = _ONE_TAGGED.findall(tagged.group(0)), text[: tagged.start()].rstrip()
    else:
        bodies, said = [text.removeprefix("```json").removesuffix("```").strip()], ""
    calls = []
    for body in bodies:
        try:
            parsed = json.loads(body)
        except ValueError:
            return [], reply
        name = parsed.get("name") if isinstance(parsed, dict) else None
        if not isinstance(name, str) or name not in offered:
            return [], reply
        args = parsed.get("arguments", parsed.get("parameters", {}))
        calls.append({"id": f"text_{uuid4().hex}", "type": "function", "function": {
            "name": name, "arguments": args if isinstance(args, str) else json.dumps(args)}})
    return calls, said
