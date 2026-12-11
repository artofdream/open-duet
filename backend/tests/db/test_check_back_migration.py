import sqlite3

from tests.db.sqlite_helpers import run_alembic

BEFORE = "283b4ab68fdf"
AFTER = "b7d2a4f6c901"


def tables(database):
    with sqlite3.connect(database) as db:
        return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def test_the_table_is_added_empty_and_removed_on_downgrade(tmp_path):
    database = tmp_path / "check-backs.db"
    assert run_alembic(database, "upgrade", BEFORE).returncode == 0
    assert "check_back" not in tables(database)
    result = run_alembic(database, "upgrade", AFTER)
    assert result.returncode == 0, result.stderr
    assert "check_back" in tables(database)
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT count(*) FROM check_back").fetchone() == (0,)
        assert db.execute("SELECT count(*) FROM pragma_foreign_key_list('check_back')").fetchone() == (0,)
    assert run_alembic(database, "downgrade", BEFORE).returncode == 0
    assert "check_back" not in tables(database)


def test_a_new_row_starts_pending(tmp_path):
    database = tmp_path / "check-backs-default.db"
    assert run_alembic(database, "upgrade", AFTER).returncode == 0
    with sqlite3.connect(database) as db:
        db.execute("INSERT INTO check_back (id,owner_id,agent_id,thread_id,note,due_at) VALUES ('cb_1','o',1,2,'n','2030-01-01 00:00:00')")
        assert db.execute("SELECT status FROM check_back").fetchone() == ("pending",)
