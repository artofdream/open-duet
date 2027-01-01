import sqlite3

from tests.db.sqlite_helpers import run_alembic

BEFORE = "d3e5a7c9b1f4"
AFTER = "d8e1f4a7c235"


def tables(database):
    with sqlite3.connect(database) as db:
        return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def test_the_table_is_added_empty_and_removed_on_downgrade(tmp_path):
    database = tmp_path / "kb.db"
    assert run_alembic(database, "upgrade", BEFORE).returncode == 0
    assert "knowledge_entry" not in tables(database)
    result = run_alembic(database, "upgrade", AFTER)
    assert result.returncode == 0, result.stderr
    with sqlite3.connect(database) as db:
        db.execute("INSERT INTO knowledge_entry (owner_id,title,body,agent_ids) VALUES ('o','t','b','[]')")
        assert db.execute("SELECT all_agents FROM knowledge_entry").fetchone() == (1,)  # visible to all agents by default
    assert run_alembic(database, "downgrade", BEFORE).returncode == 0
    assert "knowledge_entry" not in tables(database)
