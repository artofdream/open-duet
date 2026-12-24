"""GET /threads/{id}/trace: one turn's tool calls, read-only, over real routes and a real database."""

import pytest
from uuid import uuid4

from tests.routers.test_threads_api import api, app_for, client_for, local_enabled  # noqa: F401
from tests.services.thread_harness import cleanup, new_thread, owner, rt, sessions  # noqa: F401
from app.services import thread_store as store

SECRET = "sk-" + "b" * 40


async def seed(sessions, thread, *calls, finish="succeeded", prompt="do it", with_event=True):
    """One turn with the given (call_id, name, input, output, ok) tool calls, stored the way adapters store them."""
    async with sessions() as db:
        turn = await store.start_turn(db, thread.id, prompt)
    async with sessions() as db:
        for call_id, name, value, output, ok in calls:
            await store.append_event(db, thread.id, "tool.started", {"call_id": call_id, "name": name, "summary": name, "input": value}, turn_id=turn.id)
            if output is not None:
                await store.append_event(db, thread.id, "tool.completed", {"call_id": call_id, "ok": ok, "output": output, "truncated": False}, turn_id=turn.id)
    if finish:
        async with sessions() as db:
            await store.finish_turn(db, turn.id, turn.owner_token, status=finish, result="done",
                                    event_type=f"turn.{finish}" if with_event else None, event_data={})
    return turn


async def test_the_newest_turn_is_traced_by_default_and_an_older_one_on_request(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    first = await seed(sessions, thread, ("a", "Bash", {"command": "git init"}, "ok", True))
    second = await seed(sessions, thread, ("b", "Write", {"file_path": "x.md", "content": "hi"}, "created", True))

    latest = (await api.get(f"/api/v1/threads/{thread.id}/trace")).json()
    assert latest["turn_id"] == second.id and [t["id"] for t in latest["turns"]] == [first.id, second.id]
    assert [(s["name"], s["replay"]) for s in latest["steps"]] == [("Write", "exact")]
    assert latest["counts"] == {"steps": 1, "exact": 1} and latest["truncated"] is False

    older = (await api.get(f"/api/v1/threads/{thread.id}/trace", params={"turn_id": first.id})).json()
    assert older["turn_id"] == first.id and [(s["name"], s["dialect"]) for s in older["steps"]] == [("Bash", "posix")]


async def test_a_thread_with_no_turns_has_an_empty_trace(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    body = (await api.get(f"/api/v1/threads/{thread.id}/trace")).json()
    assert body["turn_id"] is None and body["turns"] == [] and body["steps"] == [] and body["counts"] == {"steps": 0}


async def test_a_call_that_never_finished_in_a_finished_turn_is_shown_as_may_have_run(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("lost", "Bash", {"command": "git commit -m x"}, None, True), finish="failed")
    step = (await api.get(f"/api/v1/threads/{thread.id}/trace")).json()["steps"][0]
    assert (step["status"], step["replay"], step["output"]) == ("may_have_run", "skip", "")


async def test_secrets_never_leave_through_the_trace(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("s", "Bash", {"command": f"export KEY={SECRET}"}, f"key {SECRET}", True))
    assert SECRET not in (await api.get(f"/api/v1/threads/{thread.id}/trace")).text


async def test_another_owners_thread_and_unknown_turns_are_not_found(api, sessions, owner):
    mine = await new_thread(sessions, owner)
    await seed(sessions, mine, ("a", "Bash", {"command": "date"}, "x", True))
    stranger = await new_thread(sessions, "od_rt_" + uuid4().hex)
    try:
        assert (await api.get(f"/api/v1/threads/{stranger.id}/trace")).status_code == 404
        assert (await api.get(f"/api/v1/threads/{mine.id}/trace", params={"turn_id": 99999999})).status_code == 404
        assert (await api.get(f"/api/v1/threads/{mine.id}/trace", params={"turn_id": 0})).status_code == 422
        assert (await api.get("/api/v1/threads/99999999/trace")).status_code == 404
    finally:
        async with sessions() as db:
            from sqlalchemy import delete
            from app.db.models import Event, Thread, Turn
            await db.execute(delete(Event).where(Event.thread_id == stranger.id))
            await db.execute(delete(Turn).where(Turn.thread_id == stranger.id))
            await db.execute(delete(Thread).where(Thread.id == stranger.id))
            await db.commit()


async def test_the_trace_does_not_write_anything(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("a", "Bash", {"command": "date"}, "x", True))
    async with sessions() as db:
        before = [e.seq for e in await store.list_all_events(db, thread.id)]
    for _ in range(2):
        assert (await api.get(f"/api/v1/threads/{thread.id}/trace")).status_code == 200
    async with sessions() as db:
        assert [e.seq for e in await store.list_all_events(db, thread.id)] == before


async def test_a_finished_turn_with_no_terminal_event_still_shows_its_dangling_call_as_may_have_run(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("lost", "Bash", {"command": "git commit -m x"}, None, True), finish="failed", with_event=False)
    step = (await api.get(f"/api/v1/threads/{thread.id}/trace")).json()["steps"][0]
    assert step["status"] == "may_have_run"


async def test_a_turn_still_running_shows_its_open_call_as_running(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("open", "Bash", {"command": "sleep 30"}, None, True), finish=None)
    assert (await api.get(f"/api/v1/threads/{thread.id}/trace")).json()["steps"][0]["status"] == "running"


async def test_workflow_draft_is_built_from_a_finished_turn_and_saves_nothing(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("a", "Bash", {"command": "git status"}, "clean", True),
               ("b", "Write", {"file_path": "x.md", "content": "hi"}, "created", True))
    body = (await api.get(f"/api/v1/threads/{thread.id}/workflow-draft")).json()
    assert [(s["name"], s["replay"]) for s in body["steps"]] == [("Write", "exact")]
    assert body["left_out"] == {"read_only": 1} and body["quality"] == "exact" and body["inputs"] == []


async def test_workflow_draft_refuses_an_unfinished_or_failed_turn_and_an_unknown_one(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    assert (await api.get(f"/api/v1/threads/{thread.id}/workflow-draft")).status_code == 404  # no turns
    await seed(sessions, thread, ("a", "Bash", {"command": "make"}, "x", False), finish="failed")
    assert (await api.get(f"/api/v1/threads/{thread.id}/workflow-draft")).status_code == 409
    assert (await api.get(f"/api/v1/threads/{thread.id}/workflow-draft", params={"turn_id": 999999})).status_code == 404


async def test_workflow_draft_hides_secrets(api, sessions, owner):
    thread = await new_thread(sessions, owner)
    await seed(sessions, thread, ("s", "Bash", {"command": f"export KEY={SECRET}"}, "ok", True))
    assert SECRET not in (await api.get(f"/api/v1/threads/{thread.id}/workflow-draft")).text
