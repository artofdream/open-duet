"""Path resolution and export roots for each agent's Data workspace."""

from pathlib import Path

from app.desktop import profile
from app.services import agent_memory, local_claude_runner
from app.services.data_types import DATA_DB_FILE, DATA_TMP_DIR, SHEET_FILE


def agent_data_dir(agent_id: int) -> Path:
    """Canonical per-agent folder holding data.duckdb, sheet.json, and temp spill files."""
    return agent_memory.agent_home(agent_id)


def db_path(agent_id: int) -> Path:
    return agent_data_dir(agent_id) / DATA_DB_FILE


def sheet_path(agent_id: int) -> Path:
    return agent_data_dir(agent_id) / SHEET_FILE


def tmp_dir(agent_id: int) -> Path:
    return agent_data_dir(agent_id) / DATA_TMP_DIR


def legacy_agent_dir(agent_id: int) -> Path:
    """Previous SQLite Data prototype folder, checked once during migration."""
    prof = profile.current()
    base_dir = prof.data_dir if prof and prof.data_dir else Path("data")
    return base_dir / "agents" / str(int(agent_id))


def legacy_sqlite_path(agent_id: int) -> Path:
    return legacy_agent_dir(agent_id) / "data.db"


def legacy_queries_path(agent_id: int) -> Path:
    return legacy_agent_dir(agent_id) / "recent_queries.json"


def has_agent_data(agent_id: int) -> bool:
    """True when an agent already created a DuckDB database, sheet, or legacy SQLite DB."""
    return (
        db_path(agent_id).exists()
        or sheet_path(agent_id).exists()
        or legacy_sqlite_path(agent_id).exists()
    )


def export_roots_for(agent_id: int, cwd: str | Path | None = None) -> list[str]:
    """Ordered allowed export destinations: working folder (or agent home) first, then ~/Downloads."""
    roots: list[str] = []
    if cwd:
        try:
            roots.append(str(Path(cwd).resolve()))
        except OSError:
            pass
    agent_home = str(agent_data_dir(agent_id).resolve())
    if agent_home not in roots:
        roots.append(agent_home)
    ws = str(local_claude_runner.workspace_dir().resolve())
    if ws not in roots:
        roots.append(ws)
    downloads = Path.home() / "Downloads"
    if downloads.is_dir():
        dl = str(downloads.resolve())
        if dl not in roots:
            roots.append(dl)
    return roots
