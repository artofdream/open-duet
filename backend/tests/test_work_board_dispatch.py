"""Tests for WorkBoard DAG validation, cycle detection, promotion, and auto-dispatch."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.db.models import Agent, Thread, Turn, WorkColumn, WorkItem
from app.services import work_board_rules, work_board_tools, work_dispatcher, work_planner


def test_cycle_detection_and_labels():
    # 1 -> 2 -> 3, adding 1 to needs of 3 closes cycle
    graph = {1: [], 2: [1], 3: [2]}
    assert work_board_rules.closes_cycle(graph, 1, [3]) is True
    assert work_board_rules.closes_cycle(graph, 4, [3]) is False

    labels = work_board_rules.validate_labels({"env": "prod", "team_1": "alpha"})
    assert labels == {"env": "prod", "team_1": "alpha"}

    with pytest.raises(work_board_rules.BoardRuleError):
        work_board_rules.validate_labels({"Bad Key!": "x"})


@pytest.mark.asyncio
async def test_dag_promotion_and_auto_dispatch(db_session):
    owner = "owner-board-test"
    agent = Agent(owner_id=owner, name="Builder", provider="claude")
    db_session.add(agent)
    await db_session.flush()

    board = await work_planner.default_board(db_session, owner)
    cols = {
        c.key: c
        for c in (await db_session.scalars(select(WorkColumn).where(WorkColumn.board_id == board.id))).all()
    }

    t1 = await work_planner.create_item(
        db_session,
        owner,
        {
            "board_id": board.id,
            "column_id": cols["ready"].id,
            "title": "Step 1",
            "execution_mode": "auto_dispatch",
            "agent_id": agent.id,
        },
    )
    # T2 depends on T1, so creating in ready automatically places it in waiting!
    t2 = await work_planner.create_item(
        db_session,
        owner,
        {
            "board_id": board.id,
            "column_id": cols["ready"].id,
            "title": "Step 2",
            "needs_ids": [t1.id],
            "execution_mode": "auto_dispatch",
            "agent_id": agent.id,
        },
    )
    assert t2.column_id == cols["waiting"].id

    # Trying to make T1 depend on T2 raises 409 cycle error
    with pytest.raises(Exception) as exc:
        await work_planner.update_item(db_session, owner, t1.id, t1.revision, {"needs_ids": [t2.id]})
    assert getattr(exc.value, "status_code", None) == 409

    # Move T1 to done -> T2 auto-promotes to ready
    await work_planner.move_item(db_session, None, owner, t1.id, t1.revision, "done", result="Artifact X ready")
    await db_session.refresh(t2)
    assert t2.column_id == cols["ready"].id

    # Verify dispatcher claims T2 & creates a thread + turn
    created_threads = []
    started_turns = []

    class FakeRuntime:
        owner_id = owner

        def session(self):
            class _Ctx:
                async def __aenter__(self_inner):
                    return db_session

                async def __aexit__(self_inner, *args):
                    return False

            return _Ctx()

        async def create_thread(self, *, provider, model, title, agent_id, db=None):
            # The real runtime opens a second writer session when db is omitted, which deadlocks on SQLite.
            assert db is db_session, "dispatcher must create the thread inside its own transaction"
            th = Thread(owner_id=owner, provider=provider, model=model, title=title, agent_id=agent_id)
            db_session.add(th)
            await db_session.flush()
            created_threads.append(th)
            return th

        async def send_turn(self, thread_id, prompt_text):
            started_turns.append((thread_id, prompt_text))

    rt = FakeRuntime()
    count = await work_dispatcher.tick(rt)
    assert count == 1
    assert len(started_turns) == 1
    assert "Artifact X ready" in started_turns[0][1]
    await db_session.refresh(t2)
    assert t2.column_id == cols["doing"].id
    assert t2.holder_agent_id == agent.id
    assert t2.attempts == 1


@pytest.mark.asyncio
async def test_board_tools_add_ask_and_later(db_session):
    owner = "owner-tools-test"
    agent = Agent(owner_id=owner, name="Planner", provider="claude")
    db_session.add(agent)
    await db_session.flush()

    class _Rt:
        owner_id = owner

        def session(self):
            class _Ctx:
                async def __aenter__(self_inner):
                    return db_session

                async def __aexit__(self_inner, *args):
                    return False

            return _Ctx()

    rt = _Rt()
    run = SimpleNamespace(agent_id=agent.id, thread_id=1)

    res = await work_board_tools.call(
        rt,
        run,
        "board_add",
        {
            "items": [
                {"key": "a", "title": "Draft outline", "labels": {"area": "docs"}},
                {"key": "b", "title": "Review outline", "needs": ["a"]},
            ]
        },
    )
    assert len(res["created"]) == 2
    assert res["created"][0]["state"] == "ready"
    assert res["created"][1]["state"] == "waiting"

    first_id = res["created"][0]["id"]
    await work_board_tools.call(rt, run, "board_update", {"item_id": first_id, "move": "later", "minutes": 10, "text": "Wait for CI"})
    row = await db_session.get(WorkItem, first_id)
    assert row.later_count == 1
    assert row.later_note == "Wait for CI"

    await work_board_tools.call(rt, run, "board_update", {"item_id": first_id, "move": "ask", "text": "Which target audience?"})
    await db_session.refresh(row)
    assert row.question_text == "Which target audience?"


@pytest.mark.asyncio
async def test_failed_turn_start_releases_the_hold(db_session):
    owner = "owner-release-test"
    agent = Agent(owner_id=owner, name="Builder", provider="claude")
    db_session.add(agent)
    await db_session.flush()
    board = await work_planner.default_board(db_session, owner)
    cols = {
        c.key: c
        for c in (await db_session.scalars(select(WorkColumn).where(WorkColumn.board_id == board.id))).all()
    }
    item = await work_planner.create_item(
        db_session,
        owner,
        {
            "board_id": board.id,
            "column_id": cols["ready"].id,
            "title": "Flaky start",
            "execution_mode": "auto_dispatch",
            "agent_id": agent.id,
        },
    )

    class FailingRuntime:
        owner_id = owner

        def session(self):
            class _Ctx:
                async def __aenter__(self_inner):
                    return db_session

                async def __aexit__(self_inner, *args):
                    return False

            return _Ctx()

        async def create_thread(self, *, provider, model, title, agent_id, db=None):
            th = Thread(owner_id=owner, provider=provider, model=model, title=title, agent_id=agent_id)
            db.add(th)
            await db.flush()
            return th

        async def send_turn(self, thread_id, prompt_text):
            raise RuntimeError("provider unavailable")

    await work_dispatcher.tick(FailingRuntime())
    await db_session.refresh(item)
    # The agent must not stay held with no running turn.
    assert item.holder_agent_id is None
    assert item.column_id == cols["ready"].id
    assert item.attempts == 1


class _BoardRt:
    def __init__(self, owner, db_session):
        self.owner_id, self._db = owner, db_session

    def session(self):
        db = self._db

        class _Ctx:
            async def __aenter__(self_inner):
                return db

            async def __aexit__(self_inner, *args):
                return False

        return _Ctx()


@pytest.mark.asyncio
async def test_board_tools_keep_agents_to_their_own_tasks_and_gate_dispatch(db_session):
    from app.team import service as team_service

    owner = "owner-board-authz"
    mine = Agent(owner_id=owner, name="Mine", provider="claude")
    other = Agent(owner_id=owner, name="Other", provider="claude")
    db_session.add_all([mine, other])
    await db_session.flush()
    rt = _BoardRt(owner, db_session)
    run = SimpleNamespace(agent_id=mine.id, thread_id=111)

    res = await work_board_tools.call(
        rt,
        run,
        "board_add",
        {
            "items": [
                {"title": "For me", "agent_id": mine.id},
                {"title": "For them", "agent_id": other.id},
                {"title": "For whoever"},
            ]
        },
    )
    modes = {
        (await db_session.get(WorkItem, c["id"])).title: (await db_session.get(WorkItem, c["id"])).execution_mode
        for c in res["created"]
    }
    # An agent starts work for itself only; everything else waits for a person.
    assert modes == {"For me": "auto_dispatch", "For them": "manual", "For whoever": "manual"}

    ids = {c["title"]: c["id"] for c in res["created"]}
    # Another agent's task cannot be settled from this run...
    with pytest.raises(team_service.TeamError) as exc:
        await work_board_tools.call(rt, run, "board_update", {"item_id": ids["For them"], "move": "done", "text": "x"})
    assert exc.value.code == "forbidden"
    theirs = await db_session.get(WorkItem, ids["For them"])
    assert theirs.completed_at is None
    # ...but its own task, and a task nobody holds, can.
    for title in ("For me", "For whoever"):
        out = await work_board_tools.call(rt, run, "board_update", {"item_id": ids[title], "move": "later", "minutes": 5})
        assert out["ok"] is True

    # Bad input is a TeamError, not a ValueError or a database error.
    for bad in ({"items": [{"title": "x", "agent_id": "abc"}]},):
        with pytest.raises(team_service.TeamError):
            await work_board_tools.call(rt, run, "board_add", bad)
    with pytest.raises(team_service.TeamError):
        await work_board_tools.call(rt, run, "board_update", {"item_id": ids["For me"], "move": "later", "minutes": "soon"})
