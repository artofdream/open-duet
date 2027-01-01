"""Tests for extended automations API: filtering, calendar, bulk pause, duplicate, move, run cancel, webhook filters/attempts, and calendar calls."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import delete, select

from app.core.config import settings
from app.db.models import Agent, CalendarCall, Room, RoomMember, Routine, RoutineRun, RoutineWebhookAttempt
from app.routers.calendar_calls import router as calendar_calls_router
from app.routers.hooks import router as hooks_router
from app.routers.routines import router as routines_router
from app.services import agent_store, routine_schedule
from app.services import routine_service as service
from tests.services.thread_harness import (  # noqa: F401
    cleanup,
    cli,
    owner,
    rt,
    sessions,
)


@pytest.fixture(autouse=True)
def local_enabled(monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_EXECUTION_ENABLED", True)
    monkeypatch.setattr(settings, "LOCAL_ALLOWED_HOSTS", "localhost,127.0.0.1,[::1]")


@pytest.fixture(autouse=True)
async def ext_cleanup(sessions, owner):
    yield
    async with sessions() as db:
        rids = select(Routine.id).where(Routine.owner_id == owner)
        await db.execute(delete(RoutineWebhookAttempt).where(RoutineWebhookAttempt.routine_id.in_(rids)))
        await db.execute(delete(RoutineRun).where(RoutineRun.routine_id.in_(rids)))
        await db.execute(delete(Routine).where(Routine.owner_id == owner))
        await db.execute(delete(CalendarCall).where(CalendarCall.owner_id == owner))
        room_ids = select(Room.id).where(Room.owner_id == owner)
        await db.execute(delete(RoomMember).where(RoomMember.room_id.in_(room_ids)))
        await db.execute(delete(Room).where(Room.owner_id == owner))
        await db.execute(delete(Agent).where(Agent.owner_id == owner))
        await db.commit()


@pytest.fixture
def scheduler(rt):
    return service.RoutineScheduler(runtime=rt)


@pytest.fixture
async def api(scheduler):
    app = FastAPI()
    app.include_router(routines_router, prefix="/api/v1")
    app.include_router(calendar_calls_router, prefix="/api/v1")
    app.include_router(hooks_router)
    app.dependency_overrides[service.get_scheduler] = lambda: scheduler
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app, client=("127.0.0.1", 50000)),
        base_url="http://localhost",
    ) as client:
        yield client


@pytest.fixture
async def agents(sessions, owner):
    async with sessions() as db:
        a1 = await agent_store.create_agent(db, owner_id=owner, name="Alpha " + uuid4().hex[:6])
        a2 = await agent_store.create_agent(db, owner_id=owner, name="Beta " + uuid4().hex[:6])
        return a1, a2


@pytest.fixture
async def stop_webhook_workers(scheduler, rt):
    yield
    # Webhook acceptance kicks the routine scheduler in the background. Stop
    # its pass and any fake turn before ext_cleanup deletes the routine rows.
    await scheduler.shutdown(timeout=5)
    await rt.shutdown()


async def test_routine_filters_bulk_pause_duplicate_move_and_cancel(api, agents):
    a1, a2 = agents
    future = (datetime.now(UTC) + timedelta(days=2)).replace(minute=0, second=0, microsecond=0)

    r1 = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Alpha Morning",
                "prompt": "Check inbox",
                "schedule_kind": "weekdays",
                "schedule_spec": {"days": [1, 2, 3, 4, 5], "time": "09:00"},
                "duration_minutes": 45,
                "same_conversation": True,
            },
        )
    ).json()
    r2 = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a2.id,
                "name": "Beta Once",
                "prompt": "Run report",
                "schedule_kind": "once",
                "schedule_spec": {"at": future.isoformat()},
                "duration_minutes": 60,
            },
        )
    ).json()

    # Filtered list_routines
    only_a1 = (await api.get(f"/api/v1/routines?agent_id={a1.id}")).json()
    assert [r["id"] for r in only_a1] == [r1["id"]]
    search = (await api.get("/api/v1/routines?q=Beta")).json()
    assert [r["id"] for r in search] == [r2["id"]]

    # Duplicate routine (always paused)
    dup_res = await api.post(f"/api/v1/routines/{r1['id']}/duplicate")
    assert dup_res.status_code == 201, dup_res.text
    dup = dup_res.json()
    assert dup["paused"] is True
    assert "(copy)" in dup["name"]
    assert dup["duration_minutes"] == 45
    assert dup["same_conversation"] is True

    # Bulk pause & resume
    bulk_pause = (
        await api.post(
            "/api/v1/routines/bulk-pause",
            json={"routine_ids": [r1["id"], r2["id"]], "paused": True},
        )
    ).json()
    assert len(bulk_pause["updated"]) == 2
    assert all(r["paused"] is True for r in bulk_pause["updated"])
    bulk_resume = (
        await api.post(
            "/api/v1/routines/bulk-pause",
            json={"routine_ids": [r1["id"], r2["id"]], "paused": False},
        )
    ).json()
    assert all(r["paused"] is False for r in bulk_resume["updated"])

    # Move schedule on calendar (shift weekdays & reject cron)
    shifted_at = (datetime.now(UTC) + timedelta(days=3)).replace(hour=14, minute=15, second=0, microsecond=0)
    moved = (
        await api.post(f"/api/v1/routines/{r1['id']}/move", json={"target_at": shifted_at.isoformat()})
    ).json()
    assert moved["schedule_spec"]["time"] == "14:15"

    # Run now + cancel
    run_res = await api.post(f"/api/v1/routines/{r1['id']}/run")
    assert run_res.status_code == 202
    run = run_res.json()
    cancel_res = await api.post(f"/api/v1/routines/{r1['id']}/runs/{run['id']}/cancel")
    assert cancel_res.status_code == 200
    assert cancel_res.json()["state"] == "cancelled"

    # Calendar endpoint returns events with agent_id, duration_minutes, trigger_kind
    win_start = (datetime.now(UTC) - timedelta(days=1)).isoformat()
    win_end = (datetime.now(UTC) + timedelta(days=10)).isoformat()
    cal = (await api.get("/api/v1/routines/calendar", params={"start": win_start, "end": win_end, "agent_id": a2.id})).json()
    assert any(ev["routine_id"] == r2["id"] and ev["agent_id"] == a2.id and ev["duration_minutes"] == 60 for ev in cal["events"])


async def test_webhook_filters_attempts_and_test_fire(api, agents, stop_webhook_workers):
    a1, _ = agents
    r = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Filtered Hook",
                "prompt": "Handle event",
                "schedule_kind": "manual",
                "webhook_event_types": ["push"],
                "webhook_payload_filter": {"ref": "refs/heads/main"},
                "webhook_max_pending": 5,
            },
        )
    ).json()
    hook = (await api.post(f"/api/v1/routines/{r['id']}/webhook")).json()
    secret = hook["secret"]
    assert hook["routine"]["webhook_enabled"] is True

    # Wrong event -> ignored (202 run_id None) and recorded in attempts
    res_ignored = await api.post(
        f"/hooks/{r['id']}",
        headers={"Authorization": f"Bearer {secret}", "X-GitHub-Event": "issues"},
        json={"ref": "refs/heads/main"},
    )
    assert res_ignored.status_code == 202
    assert res_ignored.json()["run_id"] is None

    # Matching event + payload filter -> queues run and logs accepted attempt
    res_ok = await api.post(
        f"/hooks/{r['id']}",
        headers={"Authorization": f"Bearer {secret}", "X-GitHub-Event": "push"},
        json={"ref": "refs/heads/main", "after": "abc"},
    )
    assert res_ok.status_code == 202
    assert isinstance(res_ok.json()["run_id"], int)

    # Test fire endpoint works with owner access
    test_res = await api.post(
        f"/api/v1/routines/{r['id']}/webhook/test",
        json={"payload": '{"ref":"refs/heads/main"}', "content_type": "application/json", "event_name": "push"},
    )
    assert test_res.status_code == 200
    assert isinstance(test_res.json()["run_id"], int)

    attempts = (await api.get(f"/api/v1/routines/{r['id']}/webhook/attempts")).json()
    outcomes = [a["outcome"] for a in attempts]
    assert "ignored" in outcomes and "accepted" in outcomes


async def test_webhook_payload_filter_matches_json_booleans(api, agents, stop_webhook_workers):
    # The filter editor stores {"pull_request.merged": true} as the string "true".
    a1, _ = agents
    r = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Merged PR Hook",
                "prompt": "Handle event",
                "schedule_kind": "manual",
                "webhook_payload_filter": {"pull_request.merged": "true"},
                "webhook_max_pending": 5,
            },
        )
    ).json()
    secret = (await api.post(f"/api/v1/routines/{r['id']}/webhook")).json()["secret"]

    merged = await api.post(
        f"/hooks/{r['id']}",
        headers={"Authorization": f"Bearer {secret}"},
        json={"action": "closed", "pull_request": {"merged": True}},
    )
    assert merged.status_code == 202
    assert isinstance(merged.json()["run_id"], int)

    closed = await api.post(
        f"/hooks/{r['id']}",
        headers={"Authorization": f"Bearer {secret}"},
        json={"action": "closed", "pull_request": {"merged": False}},
    )
    assert closed.status_code == 202
    assert closed.json()["run_id"] is None

    # A filter saved as "True" (how str() spells it) still matches.
    patched = await api.patch(f"/api/v1/routines/{r['id']}", json={"webhook_payload_filter": {"pull_request.merged": "True"}})
    assert patched.status_code == 200
    again = await api.post(
        f"/hooks/{r['id']}",
        headers={"Authorization": f"Bearer {secret}"},
        json={"action": "closed", "pull_request": {"merged": True}},
    )
    assert isinstance(again.json()["run_id"], int)


async def test_calendar_calls_crud_room_and_calendar_projection(api, agents):
    a1, a2 = agents
    when = (datetime.now(UTC) + timedelta(days=1)).replace(hour=10, minute=30, second=0, microsecond=0)
    created = (
        await api.post(
            "/api/v1/calendar-calls",
            json={
                "name": "Daily Standup",
                "description": "Review blockers",
                "agent_ids": [a1.id, a2.id],
                "schedule_kind": "daily",
                "schedule_spec": {"time": "10:30"},
                "timezone": "UTC",
                "duration_minutes": 45,
            },
        )
    )
    assert created.status_code == 201, created.text
    call = created.json()
    assert call["duration_minutes"] == 45
    assert call["agent_ids"] == [a1.id, a2.id]

    room_res = await api.post(f"/api/v1/calendar-calls/{call['id']}/room")
    assert room_res.status_code == 200
    assert isinstance(room_res.json()["room_id"], int)

    cal = (
        await api.get(
            "/api/v1/routines/calendar",
            params={
                "start": datetime.now(UTC).isoformat(),
                "end": (when + timedelta(days=3)).isoformat(),
                "kind": "call",
            },
        )
    ).json()
    assert any(ev["kind"] == "call" and ev["call_id"] == call["id"] and ev["duration_minutes"] == 45 for ev in cal["events"])

    del_res = await api.delete(f"/api/v1/calendar-calls/{call['id']}")
    assert del_res.status_code == 204


def test_limit_reset_and_interval_constraints():
    now = datetime(2026, 6, 1, 8, 0, tzinfo=UTC)
    lr = routine_schedule.normalize("limit_reset", {"engine": "claude", "repeat": "every_reset"}, "UTC", now=now)
    assert lr == {"engine": "claude", "repeat": "every_reset"}
    assert "claude" in routine_schedule.summary("limit_reset", lr, "UTC").lower()

    iv = routine_schedule.normalize(
        "interval",
        {
            "every_minutes": 60,
            "anchor": "2026-06-01T08:00:00+00:00",
            "weekdays": [1, 3, 5],
            "window": {"start": "09:00", "end": "17:00"},
        },
        "UTC",
        now=now,
    )
    nxt = routine_schedule.next_after("interval", iv, "UTC", now)
    assert nxt == datetime(2026, 6, 1, 9, 0, tzinfo=UTC)
