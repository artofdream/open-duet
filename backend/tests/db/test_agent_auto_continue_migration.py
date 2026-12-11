import sqlite3

from tests.db.sqlite_helpers import run_alembic

BEFORE = "b7d2a4f6c901"
AFTER = "c4e8a1d7f203"


def columns(database):
    with sqlite3.connect(database) as db:
        return {row[1] for row in db.execute("PRAGMA table_info(agent)")}


def test_existing_agents_start_with_it_off_and_downgrade_removes_it(tmp_path):
    database = tmp_path / "auto-continue.db"
    assert run_alembic(database, "upgrade", BEFORE).returncode == 0
    assert "auto_continue" not in columns(database)
    with sqlite3.connect(database) as db:
        db.execute("INSERT INTO agent (owner_id, name, provider) VALUES ('o', 'Old agent', 'claude')")
    result = run_alembic(database, "upgrade", AFTER)
    assert result.returncode == 0, result.stderr
    assert "auto_continue" in columns(database)
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT auto_continue FROM agent WHERE name='Old agent'").fetchone() == (0,)
    assert run_alembic(database, "downgrade", BEFORE).returncode == 0
    assert "auto_continue" not in columns(database)
