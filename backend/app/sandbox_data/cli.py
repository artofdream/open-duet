"""Command line of the helper bundle (the zipapp's __main__): `daemon`, `mcp`, `version`.

Paths and ids come from flags, falling back to the environment the control plane's bootstrap sets
(SUPARAGENT_DATA_MAILBOX, SUPARAGENT_DATA_AGENTS_DIR, SUPARAGENT_DATA_AGENT_ID); the values are absolute paths on the
box. `version` and `mcp --help` import neither DuckDB nor the data engine, so they work on a box that has no DuckDB yet.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys

from app.services.data_remote_protocol import ENV_AGENT_ID, ENV_AGENTS_DIR, ENV_MAILBOX, PROTOCOL_VERSION

try:
    from app.sandbox_data._version import VERSION
except ImportError:
    VERSION = "dev"


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="data-helper", description="Suparagent Data helper for a Boat sandbox.")
    sub = parser.add_subparsers(dest="command", required=True)

    daemon = sub.add_parser("daemon", help="hold the agents' DuckDB files and answer mailbox requests")
    daemon.add_argument("--mailbox", default=os.environ.get(ENV_MAILBOX), help=f"absolute mailbox folder (${ENV_MAILBOX})")
    daemon.add_argument("--agents-dir", default=os.environ.get(ENV_AGENTS_DIR), help=f"absolute agents folder (${ENV_AGENTS_DIR})")
    daemon.add_argument("--workers", type=int, default=8, help="requests run at once")
    daemon.add_argument("--no-external", action="store_true", help="keep the external-read guard on (default: off, the sandbox is the boundary)")

    mcp = sub.add_parser("mcp", help="stdio MCP server for one agent; each tool call goes to the daemon")
    mcp.add_argument("--mailbox", default=os.environ.get(ENV_MAILBOX), help=f"absolute mailbox folder (${ENV_MAILBOX})")
    mcp.add_argument("--agent-id", type=int, default=_env_int(ENV_AGENT_ID), help=f"the agent (${ENV_AGENT_ID})")
    mcp.add_argument("--timeout", type=float, default=180.0, help="seconds to wait for one tool call")

    sub.add_parser("version", help="print the bundle version and protocol as JSON")
    return parser


def _env_int(name: str) -> int | None:
    try:
        return int(os.environ[name])
    except (KeyError, ValueError):
        return None


def main(argv: list[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    if args.command == "version":
        print(json.dumps({"version": VERSION, "protocol": PROTOCOL_VERSION}))
        return 0
    if args.command == "mcp":
        if not args.mailbox or args.agent_id is None:
            parser.error(f"mcp needs --mailbox and --agent-id (or ${ENV_MAILBOX} and ${ENV_AGENT_ID})")
        from app.sandbox_data.mcp_shim import serve

        return serve(args.mailbox, args.agent_id, timeout=args.timeout)
    if not args.mailbox or not args.agents_dir:
        parser.error(f"daemon needs --mailbox and --agents-dir (or ${ENV_MAILBOX} and ${ENV_AGENTS_DIR})")
    for name in ("mailbox", "agents_dir"):
        if not os.path.isabs(getattr(args, name)):
            parser.error(f"--{name.replace('_', '-')} must be an absolute path")
    os.environ[ENV_AGENTS_DIR] = args.agents_dir
    from app.sandbox_data.daemon import AlreadyRunning, Daemon

    daemon = Daemon(args.mailbox, args.agents_dir, version=VERSION, workers=args.workers, allow_external=not args.no_external)
    try:
        asyncio.run(daemon.run())
    except AlreadyRunning as exc:
        print(str(exc), file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
