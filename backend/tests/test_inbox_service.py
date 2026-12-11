"""Tests for the unified Approval Inbox service & thread live wait states."""

from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.db.models import Agent, AgentJob, Approval, Event, Thread, Turn, WorkColumn, WorkItem
from app.services import inbox_service, notification_feed, thread_store, work_planner


@pytest.mark.asyncio
async def test_inbox_for_you_vs_activity_and_done_guards(db_session):
    owner = "owner-inbox-test"
    agent = Agent(owner_id=owner, name="PlannerBot", provider="claude")
    db_session.add(agent)
    await db_session.flush()

    thread = Thread(
        owner_id=owner,
        title="Deploy API",
        provider="claude",
        agent_id=agent.id,
        pinned=True,
        last_seq=2,
        last_read_seq=0,
    )
    db_session.add(thread)
    await db_session.flush()

    turn = Turn(
        thread_id=thread.id,
        seq=1,
        prompt_text="Ship release",
        status="running",
        owner_token="tok-1",
    )
    db_session.add(turn)
    await db_session.flush()

    db_session.add(
        Event(
            thread_id=thread.id,
            turn_id=turn.id,
            seq=1,
            type="assistant.message",
            data={"text": "Ready to deploy with bash command."},
        )
    )
    approval = Approval(
        id="app-1",
        thread_id=thread.id,
        turn_id=turn.id,
        request_id="req-1",
        tool="Bash",
        input={"command": "git status"},
        summary="Check git status",
        kind="command",
        status="pending",
    )
    db_session.add(approval)

    # Routine completed notification (activity group, should NOT inflate for_you count once read)
    notif_act = notification_feed.add(
        db_session,
        owner_id=owner,
        kind="routine_completed",
        title="Morning brief ready",
        body="All green",
        thread_id=thread.id,
        agent_id=agent.id,
        reason="finished",
        group_kind="activity",
    )
    # Failure notice (for_you group, unread)
    notif_err = notification_feed.add(
        db_session,
        owner_id=owner,
        kind="routine_failed",
        title="Nightly sync failed",
        body="Auth token expired",
        agent_id=agent.id,
        reason="notice",
        group_kind="for_you",
    )
    await db_session.flush()

    rt = SimpleNamespace(owner_id=owner)
    view = await inbox_service.build_view(rt, db_session, owner)

    # Counts: 1 open approval + 1 unread for_you notice = 2; 1 unread activity = 1
    assert view.counts.needs_you == 1
    assert view.counts.for_you == 2
    assert view.counts.activity_unread == 1
    assert view.counts.active_running == 1
    assert any(t.id == thread.id and t.is_waiting for t in view.active_threads)
    assert any(t.id == thread.id for t in view.pinned_threads)

    app_row = next(r for r in view.rows if r.id == "approval:app-1")
    assert app_row.tab == "needs-you"
    assert app_row.approval is not None
    assert app_row.approval.can_always_allow is True
    assert app_row.approval.command == "git status"

    # Context helper returns prior assistant message
    ctx = await inbox_service.read_context(db_session, owner, "approval:app-1")
    assert len(ctx) == 1
    assert "Ready to deploy" in ctx[0].text

    # Open ask CANNOT be marked done (409)
    with pytest.raises(HTTPException) as exc:
        await inbox_service.mark_row_done(db_session, owner, "approval:app-1")
    assert exc.value.status_code == 409

    # Activity notification CAN be marked done
    notif_err_id = f"notif:{notif_err.id}"
    await inbox_service.mark_row_done(db_session, owner, notif_err_id)
    view2 = await inbox_service.build_view(rt, db_session, owner)
    assert view2.counts.for_you == 1
    assert any(r.id == notif_err_id and r.tab == "done" for r in view2.rows)

    # read-all marks unread activity read and seen-state on open ask, WITHOUT resolving approval
    await inbox_service.mark_all_read(rt, db_session, owner)
    view3 = await inbox_service.build_view(rt, db_session, owner)
    assert view3.counts.activity_unread == 0
    # Open ask remains in needs-you (Still counts in for_you!)
    assert view3.counts.needs_you == 1
    assert view3.counts.for_you == 1
    assert any(r.id == f"notif:{notif_act.id}" and r.tab == "done" for r in view3.rows)


@pytest.mark.asyncio
async def test_inbox_includes_work_item_and_job_questions(db_session):
    owner = "owner-q-test"
    agent = Agent(owner_id=owner, name="Worker", provider="claude")
    db_session.add(agent)
    await db_session.flush()
    thread = Thread(owner_id=owner, title="Research thread", provider="claude", agent_id=agent.id)
    db_session.add(thread)
    await db_session.flush()

    board = await work_planner.default_board(db_session, owner)
    wait_col = (await db_session.execute(
        __import__("sqlalchemy").select(WorkColumn).where(WorkColumn.board_id == board.id, WorkColumn.key == "waiting")
    )).scalar_one()
    item = WorkItem(
        owner_id=owner,
        board_id=board.id,
        column_id=wait_col.id,
        title="Pick vendor",
        agent_id=agent.id,
        thread_id=thread.id,
        position=1,
        question_text="Should we use Vendor A or Vendor B?",
        question_asked_at=datetime.now(UTC),
    )
    db_session.add(item)

    job = AgentJob(
        owner_id=owner,
        requester_agent_id=agent.id,
        requester_thread_id=thread.id,
        requester_turn_id=1,
        assignee_agent_id=agent.id,
        assignee_thread_id=thread.id,
        brief="Compare plans",
        brief_hash="h1",
        status="needs_input",
        question="Confirm budget cap?",
    )
    db_session.add(job)
    await db_session.flush()

    rt = SimpleNamespace(owner_id=owner)
    view = await inbox_service.build_view(rt, db_session, owner)
    ids = {r.id for r in view.rows if r.tab == "needs-you"}
    assert f"task_question:{item.id}" in ids
    assert f"job_question:{job.id}" in ids

    live_map = await thread_store.thread_live_status_map(db_session, owner, [thread.id])
    assert live_map[thread.id]["is_waiting"] is True
    assert live_map[thread.id]["open_asks_count"] == 2


class _ReplyRt:
    def __init__(self, owner, db_session, fail=False):
        self.owner_id, self._db, self.fail, self.sent = owner, db_session, fail, []

    def session(self):
        db = self._db

        class _Ctx:
            async def __aenter__(self_inner):
                return db

            async def __aexit__(self_inner, *args):
                return False

        return _Ctx()

    async def send_turn(self, thread_id, text, **kwargs):
        if self.fail:
            raise RuntimeError("provider unavailable")
        self.sent.append((thread_id, text))


async def _asked_task(db_session, owner, *, with_thread=True):
    agent = Agent(owner_id=owner, name="Worker", provider="claude")
    db_session.add(agent)
    await db_session.flush()
    thread = Thread(owner_id=owner, title="Research", provider="claude", agent_id=agent.id)
    db_session.add(thread)
    await db_session.flush()
    board = await work_planner.default_board(db_session, owner)
    cols = {
        c.key: c
        for c in (await db_session.execute(
            __import__("sqlalchemy").select(WorkColumn).where(WorkColumn.board_id == board.id)
        )).scalars()
    }
    item = WorkItem(
        owner_id=owner, board_id=board.id, column_id=cols["waiting"].id, title="Pick vendor",
        agent_id=agent.id, thread_id=thread.id if with_thread else None, position=1,
        question_text="A or B?", question_asked_at=datetime.now(UTC),
    )
    db_session.add(item)
    await db_session.flush()
    return item, cols


@pytest.mark.asyncio
async def test_task_question_reply_is_sent_once_and_restored_when_the_turn_cannot_start(db_session):
    from app.routers import inbox as inbox_router
    from app.schemas.inbox import InboxReplyRequest

    owner = "owner-reply-test"
    item, cols = await _asked_task(db_session, owner)
    request = SimpleNamespace(scope={})
    row = f"task_question:{item.id}"

    # The turn cannot start: the question and its column come back, nothing is lost.
    failing = _ReplyRt(owner, db_session, fail=True)
    with pytest.raises(RuntimeError):
        await inbox_router.reply_inbox_row(row, InboxReplyRequest(text="B"), request, failing)
    await db_session.refresh(item)
    assert item.question_text == "A or B?"
    assert item.column_id == cols["waiting"].id

    # It works, and a second submit (double click or replay) is refused instead of sending again.
    rt = _ReplyRt(owner, db_session)
    ok = await inbox_router.reply_inbox_row(row, InboxReplyRequest(text="B"), request, rt)
    assert ok.thread_id == item.thread_id and len(rt.sent) == 1
    await db_session.refresh(item)
    assert item.question_text is None and item.column_id == cols["doing"].id
    with pytest.raises(HTTPException) as again:
        await inbox_router.reply_inbox_row(row, InboxReplyRequest(text="B"), request, rt)
    assert again.value.status_code == 409 and len(rt.sent) == 1


@pytest.mark.asyncio
async def test_task_question_without_a_thread_is_not_reported_as_settled(db_session):
    from app.routers import inbox as inbox_router
    from app.schemas.inbox import InboxReplyRequest

    owner = "owner-reply-nothread"
    item, _ = await _asked_task(db_session, owner, with_thread=False)
    await db_session.commit()  # the handler rolls back on refusal; keep the fixture rows
    rt = _ReplyRt(owner, db_session)
    with pytest.raises(HTTPException) as exc:
        await inbox_router.reply_inbox_row(f"task_question:{item.id}", InboxReplyRequest(text="B"), SimpleNamespace(scope={}), rt)
    assert exc.value.status_code == 409 and rt.sent == []
    await db_session.refresh(item)
    assert item.question_text == "A or B?"


@pytest.mark.asyncio
async def test_malformed_inbox_row_ids_are_404_not_500(db_session):
    from app.routers import inbox as inbox_router
    from app.schemas.inbox import InboxReplyRequest

    owner = "owner-bad-ids"
    rt = _ReplyRt(owner, db_session)
    for row in ("task_question:abc", "job_question:", "notif:1x"):
        with pytest.raises(HTTPException) as exc:
            await inbox_router.reply_inbox_row(row, InboxReplyRequest(text="hi"), SimpleNamespace(scope={}), rt)
        assert exc.value.status_code == 404
    for row in ("task_question:abc", "job_question:xyz"):
        with pytest.raises(HTTPException) as exc:
            await inbox_router.dismiss_question(row, rt)
        assert exc.value.status_code == 404
        with pytest.raises(HTTPException) as exc:
            await inbox_service.read_context(db_session, owner, row)
        assert exc.value.status_code == 404
    with pytest.raises(HTTPException) as exc:
        await inbox_service.read_context(db_session, owner, "notif:9z")
    assert exc.value.status_code == 404
