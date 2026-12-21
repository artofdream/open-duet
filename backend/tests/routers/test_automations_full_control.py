"""End-to-end runtime & contract verification for full automation controls."""

import asyncio
import hashlib
import hmac
import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import delete, select

from app.core.config import settings
from app.db.models import (
    Agent,
    CalendarCall,
    Event,
    Notification,
    Room,
    RoomDispatch,
    RoomMember,
    Routine,
    RoutineRun,
    RoutineWebhookAttempt,
)
from app.db.models.user_credential import UserCredential
from app.routers.calendar_calls import router as calendar_calls_router
from app.routers.hooks import router as hooks_router
from app.routers.routines import router as routines_router
from app.services import agent_store, app_events, composio_service, engine_usage_limits, local_claude_runner, routine_events, thread_store
from app.services import routine_service as service
from app.services.composio_client import ComposioClient
from app.services.provider_adapter import TurnOutcome
from app.team import management, policy as team_policy
from app.team.bridge import TeamBridge
from tests.services.thread_harness import (  # noqa: F401
    cleanup,
    cli,
    owner,
    rt,
    sessions,
    wait_until,
)


@pytest.fixture(autouse=True)
def local_enabled(monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_EXECUTION_ENABLED", True)
    monkeypatch.setattr(settings, "LOCAL_ALLOWED_HOSTS", "localhost,127.0.0.1,[::1]")
    monkeypatch.setattr(settings, "SUPARAGENT_PUBLIC_URL", "https://hooks.example.com")


@pytest.fixture(autouse=True)
def agent_args(cli, monkeypatch):
    inner = local_claude_runner.build_args

    def build(executable, session_id, tools=False, resume=False, approval_mode=None, **_):
        return inner(executable, session_id, tools=tools, resume=resume, approval_mode=approval_mode)

    monkeypatch.setattr(local_claude_runner, "build_args", build)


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
        await db.execute(delete(RoomDispatch).where(RoomDispatch.room_id.in_(room_ids)))
        await db.execute(delete(RoomMember).where(RoomMember.room_id.in_(room_ids)))
        await db.execute(delete(Room).where(Room.owner_id == owner))
        await db.execute(delete(Notification).where(Notification.owner_id == owner))
        await db.execute(delete(Agent).where(Agent.owner_id == owner))
        await db.execute(delete(UserCredential).where(UserCredential.user_id == owner))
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
        a1 = await agent_store.create_agent(db, owner_id=owner, name="SoloOne " + uuid4().hex[:6])
        a2 = await agent_store.create_agent(db, owner_id=owner, name="SoloTwo " + uuid4().hex[:6])
        return a1, a2


async def test_startup_run_and_overrides_applied_to_turn(api, scheduler, cli, rt, agents, monkeypatch):
    a1, _ = agents
    r_on = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Boot Check",
                "prompt": "Run boot check",
                "schedule_kind": "weekdays",
                "schedule_spec": {"days": [1, 2, 3, 4, 5], "time": "09:00"},
                "timezone": "UTC",
                "run_on_startup": True,
                "computer": "browser",
                "model_override": "claude-sonnet-4-5",
                "effort_override": "high",
                "expires_at": "2030-05-01T09:00:00",
            },
        )
    ).json()
    assert r_on["computer"] == "browser"
    assert r_on["model_override"] == "claude-sonnet-4-5"
    assert r_on["effort_override"] == "high"
    assert r_on["expires_at"].startswith("2030-05-01T09:00:00")

    await api.post(
        "/api/v1/routines",
        json={
            "agent_id": a1.id,
            "name": "Paused Boot",
            "prompt": "Should not start",
            "schedule_kind": "manual",
            "run_on_startup": True,
            "paused": True,
        },
    )

    queued = await scheduler.trigger_startup_runs()
    assert queued == 1

    observed = {}
    monkeypatch.setattr(rt, "check_engine_model", lambda provider, model: None)

    async def fake_handler(ctx, sink, gate):
        active = next(iter(rt._runs.values()))
        observed["model"] = ctx.model
        observed["effort"] = ctx.effort
        observed["works_on"] = active.works_on
        observed["prompt"] = ctx.prompt
        return TurnOutcome("succeeded", result="Boot OK")

    monkeypatch.setattr(rt.adapters["claude"], "run_turn", fake_handler)
    await scheduler.tick()
    await wait_until(lambda: not rt._runs)
    await scheduler.tick()

    assert observed["model"] == "claude-sonnet-4-5"
    assert observed["effort"] == "high"
    assert observed["works_on"] == "browser"
    assert "started on app launch" in observed["prompt"]

    runs = (await api.get(f"/api/v1/routines/{r_on['id']}/runs")).json()
    assert len(runs) == 1
    assert runs[0]["trigger"] == "startup"
    assert runs[0]["state"] == "completed"
    assert "started on app launch" in runs[0]["prompt"]


async def test_webhook_hmac_github_and_direct_post_to_thread_or_room(api, scheduler, cli, rt, sessions, owner, agents):
    a1, a2 = agents
    thread = await rt.create_thread(agent_id=a1.id, title="Target Thread")

    res = await api.post(
        "/api/v1/routines",
        json={
            "agent_id": a1.id,
            "name": "Webhook Thread Poster",
            "prompt": "Post incoming events directly",
            "schedule_kind": "manual",
            "delivery_mode": "post",
            "results_thread_id": thread.id,
            "webhook_event_types": ["push"],
        },
    )
    assert res.status_code == 201
    rid = res.json()["id"]

    hmac_res = (await api.post(f"/api/v1/routines/{rid}/webhook/hmac")).json()
    hmac_secret = hmac_res["hmac_secret"]
    assert hmac_res["routine"]["webhook_hmac_enabled"] is True

    raw = json.dumps({"text": "Deploy #42 succeeded"}).encode("utf-8")
    sig = "sha256=" + hmac.new(hmac_secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()

    bad = await api.post(
        f"/hooks/{rid}/github",
        headers={"X-Hub-Signature-256": "sha256=deadbeef", "X-GitHub-Event": "push"},
        content=raw,
    )
    assert bad.status_code == 401

    ok = await api.post(
        f"/hooks/{rid}/github",
        headers={"X-Hub-Signature-256": sig, "X-GitHub-Event": "push", "X-GitHub-Delivery": "gh-deliv-1"},
        content=raw,
    )
    assert ok.status_code == 202
    assert ok.json()["run_id"] is None

    async with sessions() as db:
        events = list((await db.execute(select(Event).where(Event.thread_id == thread.id).order_by(Event.seq))).scalars().all())
    assert any(e.type == "assistant.message" and "Deploy #42 succeeded" in e.data.get("text", "") for e in events)
    assert not rt._runs

    # Scheduled direct-post routine into a conversation also posts without invoking an AI turn.
    sched_post = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Scheduled Notice",
                "prompt": "Daily reminder text",
                "schedule_kind": "manual",
                "delivery_mode": "post",
                "results_thread_id": thread.id,
            },
        )
    ).json()
    ran = await api.post(
        f"/api/v1/routines/{sched_post['id']}/run",
        json={"override_prompt": "Ping team standup"},
    )
    assert ran.status_code == 202
    await scheduler.tick()
    runs = (await api.get(f"/api/v1/routines/{sched_post['id']}/runs")).json()
    assert runs[0]["state"] == "completed"
    assert not rt._runs

    del_hmac = await api.delete(f"/api/v1/routines/{rid}/webhook/hmac")
    assert del_hmac.status_code == 200
    assert del_hmac.json()["webhook_hmac_enabled"] is False
    after_disable = await api.post(
        f"/hooks/{rid}/github",
        headers={"X-Hub-Signature-256": sig, "X-GitHub-Event": "push"},
        content=raw,
    )
    assert after_disable.status_code == 401


async def test_limit_resets_api_and_scheduler_firing(api, scheduler, cli, rt, agents, monkeypatch):
    a1, _ = agents
    now = datetime.now(UTC)
    reset_at = now + timedelta(minutes=10)
    state = {"tone": "out", "left": 0, "resets_at": reset_at.isoformat()}

    async def fake_limits(engine_id: str, **kwargs):
        if "antigravity" in engine_id:
            return {
                "engine": "antigravity",
                "name": "Antigravity",
                "tone": state["tone"],
                "primary_left_percent": state["left"],
                "windows": [{"name": "Gemini 5-hour", "left_percent": state["left"], "used_percent": 100 - state["left"], "resets_at": state["resets_at"]}],
            }
        return None

    monkeypatch.setattr(engine_usage_limits, "get_engine_usage_limits", fake_limits)

    soon_routine = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Due Before Reset",
                "prompt": "Work",
                "schedule_kind": "once",
                "schedule_spec": {"at": (now + timedelta(minutes=5)).isoformat()},
                "timezone": "UTC",
            },
        )
    ).json()

    # Point agent provider at antigravity for due_before_reset counting.
    async with scheduler.session() as db:
        ag = await db.get(Agent, a1.id)
        ag.provider = "antigravity"
        await db.commit()

    resets = (await api.get("/api/v1/routines/limit-resets")).json()
    anti = next(item for item in resets if item["engine"] == "antigravity")
    assert anti["due_before_reset"] == 1

    moved = (
        await api.post(
            "/api/v1/routines/limit-resets/after-reset",
            json={"routine_id": soon_routine["id"], "engine": "antigravity", "reset_at": reset_at.isoformat()},
        )
    ).json()
    assert datetime.fromisoformat(moved["next_run_at"]) > reset_at

    # Limit-reset automation (repeat=once) arms on limit window then fires & pauses when quota resets.
    lr = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Resume After Reset",
                "prompt": "Continue blocked job",
                "schedule_kind": "limit_reset",
                "schedule_spec": {"engine": "antigravity", "repeat": "once"},
                "timezone": "UTC",
            },
        )
    ).json()

    await scheduler.tick()  # arms while tone == "out"
    assert (await api.get(f"/api/v1/routines/{lr['id']}/runs")).json() == []

    state["tone"] = "fine"
    state["left"] = 100
    await scheduler.tick()  # quota recovered -> queues & starts run, pauses routine (repeat=once)
    await wait_until(lambda: not rt._runs)

    lr_after = (await api.get(f"/api/v1/routines/{lr['id']}")).json()
    assert lr_after["paused"] is True
    lr_runs = (await api.get(f"/api/v1/routines/{lr['id']}/runs")).json()
    assert len(lr_runs) == 1
    assert lr_runs[0]["trigger"] == "limit_reset"


async def test_overlap_queue_and_run_now_payload_and_calendar_calls(api, scheduler, cli, rt, sessions, owner, agents, monkeypatch):
    a1, a2 = agents
    r = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Queue Routine",
                "prompt": "Process item",
                "schedule_kind": "manual",
                "overlap_policy": "queue",
            },
        )
    ).json()

    gate_ev = asyncio.Event()

    async def slow_handler(ctx, sink, gate):
        if "first-payload" in ctx.prompt:
            await gate_ev.wait()
        return TurnOutcome("succeeded", result="Done")

    monkeypatch.setattr(rt.adapters["claude"], "run_turn", slow_handler)

    first = await api.post(f"/api/v1/routines/{r['id']}/run", json={"payload": "first-payload"})
    assert first.status_code == 202
    await scheduler.tick()
    await wait_until(lambda: len(rt._runs) == 1)

    second = await api.post(f"/api/v1/routines/{r['id']}/run", json={"payload": "second-payload"})
    assert second.status_code == 202

    # Second run stays queued until first finishes.
    await scheduler.tick()
    runs_mid = (await api.get(f"/api/v1/routines/{r['id']}/runs")).json()
    states = {x["id"]: x["state"] for x in runs_mid}
    assert states[first.json()["id"]] == "running"
    assert states[second.json()["id"]] == "queued"

    gate_ev.set()
    await wait_until(lambda: not rt._runs)
    await scheduler.tick()  # settles first & starts second
    await wait_until(lambda: not rt._runs)
    await scheduler.tick()  # settles second

    runs_end = (await api.get(f"/api/v1/routines/{r['id']}/runs")).json()
    assert all(x["state"] == "completed" for x in runs_end)

    # Calendar calls: identical names get distinct rooms; due calls create RoomDispatch and set last_run_at.
    due_at = (datetime.now(UTC) - timedelta(seconds=10)).isoformat()
    c1 = (
        await api.post(
            "/api/v1/calendar-calls",
            json={
                "name": "Sync Standup",
                "description": "Review blockers",
                "agent_ids": [a1.id, a2.id],
                "schedule_kind": "weekdays",
                "schedule_spec": {"days": [0, 1, 2, 3, 4, 5, 6], "time": "09:00"},
                "timezone": "UTC",
            },
        )
    ).json()
    c2 = (
        await api.post(
            "/api/v1/calendar-calls",
            json={
                "name": "Sync Standup",
                "description": "Review roadmap",
                "agent_ids": [a1.id, a2.id],
                "schedule_kind": "once",
                "schedule_spec": {"at": (datetime.now(UTC) + timedelta(minutes=15)).isoformat()},
                "timezone": "UTC",
            },
        )
    ).json()
    r1 = (await api.post(f"/api/v1/calendar-calls/{c1['id']}/room")).json()
    r2 = (await api.post(f"/api/v1/calendar-calls/{c2['id']}/room")).json()
    assert r1["room_id"] != r2["room_id"]

    async with sessions() as db:
        row = await db.get(CalendarCall, c2["id"])
        row.next_run_at = datetime.now(UTC) - timedelta(seconds=5)
        await db.commit()
    await scheduler.tick()
    calls_after = {c["id"]: c for c in (await api.get("/api/v1/calendar-calls")).json()}
    assert calls_after[c2["id"]]["last_run_at"] is not None
    async with sessions() as db:
        dispatches = list((await db.execute(select(RoomDispatch).where(RoomDispatch.room_id == r2["room_id"]))).scalars().all())
    assert len(dispatches) == 2

    paused_call = (await api.patch(f"/api/v1/calendar-calls/{c1['id']}", json={"paused": True})).json()
    assert paused_call["paused"] is True and paused_call["next_run_at"] is None


async def test_multi_app_catalog_and_solo_agent_routine_tools_and_sse(api, rt, sessions, owner, agents, monkeypatch):
    a1, _ = agents

    # Non-Gmail app event catalog & upsert + filter matching.
    class FakeTriggerHandler:
        def __init__(self):
            self.triggers = {}

        def handler(self, request: httpx.Request) -> httpx.Response:
            path = request.url.path.removeprefix("/api/v3.1")
            if path == "/connected_accounts":
                return httpx.Response(200, json={"items": [{"id": "ca_gh", "toolkit": {"slug": "github"}, "alias": "work", "status": "ACTIVE"}]})
            if path == "/triggers_types":
                return httpx.Response(200, json={"items": [{
                    "slug": "GITHUB_COMMIT_EVENT",
                    "name": "New Commit",
                    "description": "Triggers on commit",
                    "type": "webhook",
                    "config": {"properties": {"repo": {"title": "Repository", "type": "string"}}, "required": ["repo"]},
                }]})
            return httpx.Response(404, json={})

    fake = FakeTriggerHandler()
    monkeypatch.setattr("app.services.composio_bridge.make_client", lambda key: ComposioClient(key, transport=httpx.MockTransport(fake.handler)))
    async with sessions() as db:
        await agent_store.update_agent(db, a1.id, connector_scopes={"github": "read"}, connector_account_scopes={"github": ["ca_gh"]})
        await composio_service._save(db, owner, {"api_key": "ak_MULTI_12345678", "user_id": "u1", "session_id": "s1"})

    cat = (await api.get(f"/api/v1/routines/app-event/events?agent_id={a1.id}")).json()["events"]
    assert len(cat) == 1
    assert cat[0]["toolkit"] == "github"
    assert cat[0]["delivery"] == "webhook"
    assert cat[0]["config_fields"][0]["name"] == "repo"
    assert cat[0]["config_fields"][0]["required"] is True

    # Solo agent routine tools (team=None) work end-to-end via management.call & TeamBridge.
    thread = await rt.create_thread(agent_id=a1.id, title="Solo Chat")
    seen = {}

    async def solo_handler(ctx, sink, gate):
        run = rt._runs[ctx.turn_id]
        created = await management.call(
            rt, run, "create_routine",
            {"agent_id": a1.id, "name": "Solo Sched", "prompt": "Check logs", "schedule_kind": "limit_reset", "schedule_spec": {"engine": "claude", "repeat": "once"}, "timezone": "UTC"},
        )
        seen["created"] = created
        listed = await management.call(rt, run, "list_routines", {"agent_id": a1.id})
        seen["listed"] = listed
        return TurnOutcome("succeeded", result="Created")

    monkeypatch.setattr(rt.adapters[thread.provider], "run_turn", solo_handler)
    turn = await rt.send_turn(thread.id, "Schedule check after limit reset")
    await wait_until(lambda: turn.id not in rt._runs)
    assert seen["created"]["routine"]["schedule_kind"] == "limit_reset"
    assert len(seen["listed"]["routines"]) == 1

    # SSE stream emits live routine events cleanly.
    async def check_sse():
        gen = routine_events.stream_frames(owner)
        hello = await anext(gen)
        assert "event: hello" in hello
        routine_events.publish(owner, "routine.changed", {"routine_id": 123})
        frame = await anext(gen)
        assert "event: routine.changed" in frame
        assert "123" in frame
        await gen.aclose()

    await check_sse()


def _sign(secret: str, body: bytes, timestamp: str | None = None) -> str:
    signed = body if timestamp is None else timestamp.encode("ascii") + b"." + body
    return "sha256=" + hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()


async def _post_routine_with_hmac(api, agent_id, thread_id, **extra):
    created = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": agent_id,
                "name": "Slice C poster",
                "prompt": "Post incoming events directly",
                "schedule_kind": "manual",
                "delivery_mode": "post",
                "results_thread_id": thread_id,
                **extra,
            },
        )
    ).json()
    secret = (await api.post(f"/api/v1/routines/{created['id']}/webhook/hmac")).json()["hmac_secret"]
    return created["id"], secret


async def test_post_mode_webhooks_are_idempotent_rate_limited_and_labelled(api, rt, sessions, agents, monkeypatch):
    a1, _ = agents
    thread = await rt.create_thread(agent_id=a1.id, title="Target Thread")
    rid, secret = await _post_routine_with_hmac(api, a1.id, thread.id)
    raw = json.dumps({"text": "Deploy #7 done"}).encode("utf-8")
    headers = {"X-Hub-Signature-256": _sign(secret, raw), "X-GitHub-Delivery": "deliv-1"}

    first = await api.post(f"/hooks/{rid}/github", headers=headers, content=raw)
    retry = await api.post(f"/hooks/{rid}/github", headers=headers, content=raw)
    assert first.status_code == retry.status_code == 202

    async with sessions() as db:
        events = list((await db.execute(select(Event).where(Event.thread_id == thread.id))).scalars().all())
    posted = [e for e in events if e.type == "assistant.message"]
    assert len(posted) == 1, "a retried delivery must not post twice"
    # Outside text is marked so it cannot pass for something the assistant wrote.
    assert posted[0].data["text"].startswith("[External webhook content, not written by the assistant]")
    assert posted[0].data["source"]["external"] is True
    assert "Deploy #7 done" in posted[0].data["text"]

    attempts = (await api.get(f"/api/v1/routines/{rid}/webhook/attempts")).json()
    assert sorted(a["outcome"] for a in attempts) == ["accepted", "duplicate"]

    # Admission control: past the per-minute cap a post is refused with 429.
    monkeypatch.setattr(service, "MAX_POST_DELIVERIES_PER_MINUTE", 2)
    statuses = []
    for n in range(2, 5):
        body = json.dumps({"text": f"event {n}"}).encode("utf-8")
        res = await api.post(
            f"/hooks/{rid}/github",
            headers={"X-Hub-Signature-256": _sign(secret, body), "X-GitHub-Delivery": f"deliv-{n}"},
            content=body,
        )
        statuses.append(res.status_code)
    assert statuses == [202, 429, 429]


async def test_hmac_replay_and_timestamp_protection(api, rt, agents):
    a1, _ = agents
    created = (
        await api.post(
            "/api/v1/routines",
            json={"agent_id": a1.id, "name": "Signed run", "prompt": "Handle it", "schedule_kind": "manual"},
        )
    ).json()
    rid = created["id"]
    secret = (await api.post(f"/api/v1/routines/{rid}/webhook/hmac")).json()["hmac_secret"]

    # No delivery id and no timestamp: an identical signed request replayed is the same delivery.
    raw = b'{"event":"build"}'
    headers = {"X-Hub-Signature-256": _sign(secret, raw)}
    one = await api.post(f"/hooks/{rid}/github", headers=headers, content=raw)
    two = await api.post(f"/hooks/{rid}/github", headers=headers, content=raw)
    assert one.status_code == two.status_code == 202
    assert one.json()["run_id"] is not None and one.json()["run_id"] == two.json()["run_id"]

    now = int(datetime.now(UTC).timestamp())
    body = b'{"event":"timed"}'
    fresh = str(now)
    ok = await api.post(
        f"/hooks/{rid}/github",
        headers={"X-Hub-Signature-256": _sign(secret, body, fresh), "X-Webhook-Timestamp": fresh},
        content=body,
    )
    assert ok.status_code == 202

    stale = str(now - 3600)
    old = await api.post(
        f"/hooks/{rid}/github",
        headers={"X-Hub-Signature-256": _sign(secret, body, stale), "X-Webhook-Timestamp": stale},
        content=body,
    )
    assert old.status_code == 401

    # A timestamp header the signature does not cover is not accepted (it could be rewritten in a replay).
    unsigned_ts = await api.post(
        f"/hooks/{rid}/github",
        headers={"X-Hub-Signature-256": _sign(secret, body), "X-Webhook-Timestamp": fresh},
        content=body,
    )
    assert unsigned_ts.status_code == 401


async def test_disabling_the_webhook_also_stops_hmac_deliveries(api, agents):
    a1, _ = agents
    created = (
        await api.post(
            "/api/v1/routines",
            json={"agent_id": a1.id, "name": "Off means off", "prompt": "Handle it", "schedule_kind": "manual"},
        )
    ).json()
    rid = created["id"]
    await api.post(f"/api/v1/routines/{rid}/webhook")
    secret = (await api.post(f"/api/v1/routines/{rid}/webhook/hmac")).json()["hmac_secret"]
    raw = b'{"event":"x"}'
    headers = {"X-Hub-Signature-256": _sign(secret, raw), "X-GitHub-Delivery": "d-1"}
    assert (await api.post(f"/hooks/{rid}/github", headers=headers, content=raw)).status_code == 202

    off = await api.delete(f"/api/v1/routines/{rid}/webhook")
    assert off.status_code == 200
    assert off.json()["webhook_enabled"] is False and off.json()["webhook_hmac_enabled"] is False
    headers["X-GitHub-Delivery"] = "d-2"
    assert (await api.post(f"/hooks/{rid}/github", headers=headers, content=raw)).status_code == 401


async def test_a_missing_limit_snapshot_neither_fires_nor_forgets(api, scheduler, rt, agents, monkeypatch):
    a1, _ = agents

    async def no_limits(engine_id: str, **kwargs):
        return None

    monkeypatch.setattr(engine_usage_limits, "get_engine_usage_limits", no_limits)
    lr = (
        await api.post(
            "/api/v1/routines",
            json={
                "agent_id": a1.id,
                "name": "Resume after reset",
                "prompt": "Continue",
                "schedule_kind": "limit_reset",
                "schedule_spec": {"engine": "antigravity", "repeat": "once"},
                "timezone": "UTC",
            },
        )
    ).json()
    scheduler._saw_limited[lr["id"]] = "out"
    await scheduler.tick()
    assert (await api.get(f"/api/v1/routines/{lr['id']}/runs")).json() == []
    assert scheduler._saw_limited[lr["id"]] == "out"


async def test_pausing_and_resuming_a_scheduled_call_keeps_its_stored_schedule(api, agents):
    a1, a2 = agents
    when = datetime.now(UTC) + timedelta(hours=2)
    made = await api.post(
        "/api/v1/calendar-calls",
        json={"name": "Standup", "agent_ids": [a1.id, a2.id], "schedule_kind": "once",
              "schedule_spec": {"at": when.isoformat()}, "timezone": "UTC"},
    )
    assert made.status_code == 201, made.text
    call = made.json()
    paused = await api.patch(f"/api/v1/calendar-calls/{call['id']}", json={"paused": True})
    assert paused.status_code == 200 and paused.json()["next_run_at"] is None
    resumed = await api.patch(f"/api/v1/calendar-calls/{call['id']}", json={"paused": False})
    assert resumed.status_code == 200
    assert datetime.fromisoformat(resumed.json()["next_run_at"]) == when

    # A one-time call whose time has passed can be paused, but resuming it says plainly that it is finished.
    async with api._transport.app.dependency_overrides[service.get_scheduler]().session() as db:
        row = await db.get(CalendarCall, call["id"])
        row.schedule_spec = {**row.schedule_spec, "at": (datetime.now(UTC) - timedelta(hours=1)).isoformat()}
        row.paused, row.next_run_at = True, None
        await db.commit()
    again = await api.patch(f"/api/v1/calendar-calls/{call['id']}", json={"paused": False})
    assert again.status_code == 409
