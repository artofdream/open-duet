"""Stand-in for `app.services.agent_memory` inside the helper bundle: only where an agent's own folder lives."""

from pathlib import Path

from app.services import local_claude_runner


def agent_home(agent_id: int) -> Path:
    """The agent's own folder. Keyed by id, like the real module, so the two layouts are the same."""
    return local_claude_runner.workspace_dir() / "agents" / str(int(agent_id))
