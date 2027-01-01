import sqlite3

from tests.db.sqlite_helpers import run_alembic

BEFORE = "c2d4e6f8a0b2"
AFTER = "d3e5a7c9b1f4"


def tables(database):
    with sqlite3.connect(database) as db:
        return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def test_the_table_is_added_empty_and_removed_on_downgrade(tmp_path):
    database = tmp_path / "tickets.db"
    assert run_alembic(database, "upgrade", BEFORE).returncode == 0
    assert "support_ticket" not in tables(database)
    result = run_alembic(database, "upgrade", AFTER)
    assert result.returncode == 0, result.stderr
    assert "support_ticket" in tables(database)
    assert run_alembic(database, "downgrade", BEFORE).returncode == 0
    assert "support_ticket" not in tables(database)


def test_a_thread_is_one_ticket_per_agent_and_tickets_go_with_the_agent(tmp_path):
    database = tmp_path / "tickets-unique.db"
    assert run_alembic(database, "upgrade", AFTER).returncode == 0
    with sqlite3.connect(database) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO agent (owner_id,name) VALUES ('o','A')")
        db.execute("INSERT INTO support_ticket (owner_id,agent_id,account_id,thread_id) VALUES ('o',1,'a','t1')")
        assert db.execute("SELECT status, reopened_count FROM support_ticket").fetchone() == ("open", 0)
        try:
            db.execute("INSERT INTO support_ticket (owner_id,agent_id,account_id,thread_id) VALUES ('o',1,'a','t1')")
            raise AssertionError("the same thread twice for one agent must be refused")
        except sqlite3.IntegrityError:
            pass
        db.execute("DELETE FROM agent WHERE id=1")
        assert db.execute("SELECT count(*) FROM support_ticket").fetchone() == (0,)
