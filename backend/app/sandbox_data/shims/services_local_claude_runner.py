"""Stand-in for `app.services.local_claude_runner` inside the helper bundle.

The data code only asks it for `workspace_dir()`. On the box that is the work folder: the parent of the agents folder
the daemon was started with (SUPARAGENT_DATA_AGENTS_DIR). `sandbox_data.handler.configure` also overwrites it with the
home it is given, so the two always agree.
"""

import os
from pathlib import Path


def workspace_dir() -> Path:
    agents = os.environ.get("SUPARAGENT_DATA_AGENTS_DIR")
    folder = Path(agents).parent if agents else Path.cwd()
    folder.mkdir(parents=True, exist_ok=True)
    return folder
