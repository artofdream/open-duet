"""Start the backend for the desktop app. Run by the launcher, not by hand:
it waits for the launcher's message on stdin (see app/desktop/entry.py)."""

import os
import sys

from app.desktop.entry import main


def _bundle_motion_env() -> None:
    """In the frozen app the motion playbook is the bundled `motion` folder (build.py adds it as data);
    host_motion.py reads its source from SUPARAGENT_MOTION_PLAYBOOK. A source checkout needs nothing."""
    bundled = getattr(sys, "_MEIPASS", None)
    if bundled and os.path.isdir(os.path.join(bundled, "motion")):
        os.environ.setdefault("SUPARAGENT_MOTION_PLAYBOOK", os.path.join(bundled, "motion"))

if __name__ == "__main__":
    if sys.argv[1:2] == ["--meeting-speech"]:
        from app.meetings.speech import main as meeting_speech
        sys.exit(meeting_speech())
    if sys.argv[1:2] == ["--native-mcp"]:
        from app.computers.native import main as native_mcp
        sys.exit(native_mcp(sys.argv[2:]))
    if sys.argv[1:2] == ["--computer-mcp"]:
        # The packaged app is one executable; an agent computer's MCP server
        # (app/computers/mcp_server.py) is started through it.
        from app.computers.mcp_server import main as computer_mcp

        sys.exit(computer_mcp(sys.argv[2:]))
    if sys.argv[1:2] == ["--host-motion-mcp"]:
        # Motion graphics render tools on this computer (app/computers/host_motion_server.py).
        _bundle_motion_env()
        from app.computers.host_motion_server import main as host_motion_mcp

        sys.exit(host_motion_mcp(sys.argv[2:]))
    if sys.argv[1:2] == ["--team-mcp"]:
        from app.team.mcp_server import main as team_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(team_mcp())
    if sys.argv[1:2] == ["--memory-mcp"]:
        from app.memory_mcp_server import main as memory_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(memory_mcp())
    if sys.argv[1:2] == ["--pages-mcp"]:
        from app.pages_mcp_server import main as pages_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(pages_mcp())
    if sys.argv[1:2] == ["--checkback-mcp"]:
        from app.checkback_mcp_server import main as checkback_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(checkback_mcp())
    if sys.argv[1:2] == ["--data-mcp"]:
        from app.data_mcp_server import main as data_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(data_mcp())
    if sys.argv[1:2] == ["--composio-mcp"]:
        from app.composio_mcp_server import main as composio_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(composio_mcp())
    if sys.argv[1:2] == ["--community-mcp"]:
        from app.community_mcp_server import main as community_mcp
        sys.argv = [sys.argv[0], *sys.argv[2:]]
        sys.exit(community_mcp())
    _bundle_motion_env()
    code = main()
    # Leave without interpreter shutdown. A thread may still be blocked reading
    # stdin (the launcher's message, or the lifeline); Python aborts with a fatal
    # error, and a garbage exit code, when it finalizes while one holds stdin's
    # buffer lock. Everything that matters (server shutdown, the database) has
    # finished by now, and the exit code is part of the contract with the launcher.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except (OSError, ValueError):
            pass
    os._exit(code)
