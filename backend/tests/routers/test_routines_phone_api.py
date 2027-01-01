"""What a `manage` phone may do with routines: list, read runs, and run one that asks before acting."""

from uuid import uuid4

from app.auth.policy import Principal
from app.db.models import Routine
from app.services import agent_store
from tests.routers.test_routines_api import (  # noqa: F401
    agent_args,
    app_for,
    client_for,
    local_enabled,
    routine_cleanup,
    scheduler,
)
from tests.services.thread_harness import cleanup, cli, owner, rt, sessions  # noqa: F401

PHONE = Principal(kind="device", scopes=("chat", "files", "manage"))
MEMBER = Principal(kind="browser", scopes=("chat", "files", "manage"), permissions=("chat", "files", "agents"))


def acting_as(app, principal):
    async def wrapped(scope, receive, send):
        if scope["type"] == "http":
            scope.setdefault("state", {})["auth"] = principal
        await app(scope, receive, send)

    return wrapped


async def make_routine(owner_client, sessions, owner):
    async with sessions() as db:
        agent = await agent_store.create_agent(db, owner_id=owner, name="Runner " + uuid4().hex[:6])
    reply = await owner_client.post("/api/v1/routines", json={
        "agent_id": agent.id, "name": "Report", "prompt": "Write it",
        "schedule_kind": "manual", "schedule_spec": {}, "timezone": "UTC",
    })
    assert reply.status_code == 201, reply.text
    return reply.json()["id"]


async def test_a_phone_runs_a_routine_without_overrides_and_never_sees_run_inputs(scheduler, sessions, owner):
    app = app_for(scheduler)
    async with client_for(app) as admin, client_for(acting_as(app, PHONE)) as phone:
        routine_id = await make_routine(admin, sessions, owner)
        assert [r["id"] for r in (await phone.get("/api/v1/routines")).json()] == [routine_id]
        for body in ({"override_prompt": "delete everything"}, {"payload": "x"}, {"event_name": "push"}):
            refused = await phone.post(f"/api/v1/routines/{routine_id}/run", json=body)
            assert refused.status_code == 403 and refused.json()["detail"]["error_code"] == "field_requires_admin"
        run = await phone.post(f"/api/v1/routines/{routine_id}/run")
        assert run.status_code == 202, run.text
        assert run.json()["prompt"] is None and run.json()["trigger_payload"] is None
        runs = (await phone.get(f"/api/v1/routines/{routine_id}/runs")).json()
        assert len(runs) == 1 and runs[0]["prompt"] is None
        assert (await admin.get(f"/api/v1/routines/{routine_id}/runs")).json()[0]["prompt"]


async def test_a_phone_cannot_start_a_routine_that_acts_without_asking(scheduler, sessions, owner):
    app = app_for(scheduler)
    async with client_for(app) as admin, client_for(acting_as(app, PHONE)) as phone:
        routine_id = await make_routine(admin, sessions, owner)
        async with sessions() as db:
            (await db.get(Routine, routine_id)).uninterrupted_access = True
            await db.commit()
        refused = await phone.post(f"/api/v1/routines/{routine_id}/run")
        assert refused.status_code == 403 and refused.json()["detail"]["error_code"] == "routine_requires_admin"
        assert (await phone.get(f"/api/v1/routines/{routine_id}/runs")).json() == []


async def test_a_member_with_the_same_scope_has_no_routines(scheduler, sessions, owner):
    app = app_for(scheduler)
    async with client_for(app) as admin, client_for(acting_as(app, MEMBER)) as member:
        routine_id = await make_routine(admin, sessions, owner)
        for method, path in (("GET", "/routines"), ("GET", f"/routines/{routine_id}/runs"), ("POST", f"/routines/{routine_id}/run")):
            refused = await member.request(method, f"/api/v1{path}")
            assert refused.status_code == 403, (method, path)
