"""Tests for Team Map projections, department metadata, coordination prompts, and map dispatch."""

import asyncio
from datetime import UTC, datetime

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import select

from app.db.models import Agent, AgentJob, Computer, Room, RoomMember, Team, Thread, Turn
from app.routers.agents import get_runtime as agents_get_runtime, router as agents_router
from app.routers.rooms import router as rooms_router
from app.routers.team import get_runtime, router as team_router
from app.services import agent_store, thread_store
from app.services.local_access_policy import require_local_access
from app.team import departments, prompt as team_prompt
from tests.services.thread_harness import cleanup, owner, sessions, wait_until  # noqa: F401
from tests.team.test_collaboration import Engine, harness  # noqa: F401


@pytest.fixture
async def api(harness):
    rt = harness[0]
    app = FastAPI()
    app.include_router(agents_router)
    app.include_router(rooms_router)
    app.include_router(team_router)
    app.dependency_overrides[get_runtime] = lambda: rt
    app.dependency_overrides[agents_get_runtime] = lambda: rt
    app.dependency_overrides[require_local_access] = lambda: None
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        yield client


async def test_team_map_projection_and_privacy(api, harness, sessions, owner):
    rt, _engine, lead, worker = harness

    # Create a room linking Lead & Reviewer plus an active delegation job and a computer.
    room_res = await api.post(
        "/rooms",
        json={"name": "Sync Room", "member_ids": [lead.id, worker.id], "default_responder_kind": "mentions"},
    )
    assert room_res.status_code == 201
    room = room_res.json()

    async with sessions() as db:
        t_req = await thread_store.create_thread(db, owner_id=owner, title="Req", provider="claude", agent_id=lead.id)
        t_ass = await thread_store.create_thread(db, owner_id=owner, title="Ass", provider="claude", agent_id=worker.id)
        turn = Turn(thread_id=t_req.id, seq=1, prompt_text="secret prompt text", status="running")
        db.add(turn)
        await db.flush()
        db.add(
            AgentJob(
                owner_id=owner,
                requester_agent_id=lead.id,
                requester_thread_id=t_req.id,
                requester_turn_id=turn.id,
                assignee_agent_id=worker.id,
                assignee_thread_id=t_ass.id,
                mode="work",
                brief="CONFIDENTIAL_SECRET_BRIEF_DO_NOT_LEAK",
                brief_hash="hash1",
                status="running",
            )
        )
        db.add(
            Computer(
                owner_id=owner,
                agent_id=worker.id,
                provider="docker",
                kind="desktop",
                browser_enabled=True,
                image="desktop:latest",
                state="running",
            )
        )
        await db.commit()

    res = await api.get("/team/map")
    assert res.status_code == 200
    body = res.json()
    raw_text = res.text

    # Privacy invariant: never leak brief/prompt bodies.
    assert "CONFIDENTIAL_SECRET_BRIEF_DO_NOT_LEAK" not in raw_text
    assert "secret prompt text" not in raw_text

    assert len(body["collaborations"]) == 1
    assert body["collaborations"][0]["room_id"] == room["id"]
    assert set(body["collaborations"][0]["agent_ids"]) == {lead.id, worker.id}

    assert len(body["running"]) == 1
    assert body["running"][0]["source_agent_id"] == lead.id
    assert body["running"][0]["target_agent_id"] == worker.id
    assert body["running"][0]["status"] == "running"

    assert len(body["computers"]) == 1
    assert body["computers"][0]["agent_id"] == worker.id
    assert body["computers"][0]["state"] == "running"
    assert body["computers"][0]["browser_enabled"] is True


async def test_department_meta_coordination_and_rename_sync(api, harness, sessions, owner):
    _rt, _engine, lead, worker = harness

    assign_res = await api.post("/team/departments/assign", json={"section": "Engineering", "agent_ids": [lead.id]})
    assert assign_res.status_code == 200
    assert "Engineering" in assign_res.json()["sections"]

    brief_res = await api.put(
        "/team/departments/brief",
        json={"section": "Engineering", "brief": "Use strict PR review rules."},
    )
    assert brief_res.status_code == 200
    assert brief_res.json()["briefs"]["Engineering"]["text"] == "Use strict PR review rules."
    mem_key = brief_res.json()["memory_keys"]["Engineering"]
    assert mem_key.startswith("team:")

    too_big = await api.put(
        "/team/departments/brief",
        json={"section": "Engineering", "brief": "x" * 25_000},
    )
    assert too_big.status_code == 422

    defaults_res = await api.put(
        "/team/departments/defaults",
        json={"section": "Engineering", "defaults": {"approval_mode": "plan", "provider": "claude"}},
    )
    assert defaults_res.status_code == 200
    assert defaults_res.json()["defaults"]["Engineering"]["approval_mode"] == "plan"

    coord_res = await api.put(
        "/team/departments/coordination",
        json={"enabled": True, "mode": "chiefs", "links": [["Research", "Engineering"], ["Engineering", "Research"]]},
    )
    assert coord_res.status_code == 200
    coord = coord_res.json()["coordination"]
    assert coord["enabled"] is True
    assert coord["mode"] == "chiefs"
    assert coord["links"] == [["Engineering", "Research"]]

    # Rename Engineering -> Platform Engineering via agents endpoint and confirm metadata follows.
    ren = await api.post(
        "/agents/sidebar-sections/rename",
        json={"old_name": "Engineering", "new_name": "Platform Engineering"},
    )
    assert ren.status_code == 200
    after_ren = (await api.get("/team/departments")).json()
    assert after_ren["briefs"]["Platform Engineering"]["text"] == "Use strict PR review rules."
    assert after_ren["memory_keys"]["Platform Engineering"] == mem_key
    assert after_ren["coordination"]["links"] == [["Platform Engineering", "Research"]]

    # Remove section via agents endpoint and confirm cleanup.
    rem = await api.post("/agents/sidebar-sections/remove", json={"name": "Platform Engineering"})
    assert rem.status_code == 200
    after_rem = (await api.get("/team/departments")).json()
    assert "Platform Engineering" not in after_rem["briefs"]
    assert after_rem["coordination"]["links"] == []


async def test_prompt_injects_department_brief_and_cross_dept_peers(api, harness, sessions, owner):
    _rt, _engine, lead, worker = harness

    async with sessions() as db:
        research_lead = await agent_store.create_agent(
            db, owner_id=owner, name="Research Lead", section="Research", is_department_lead=True
        )
        research_helper = await agent_store.create_agent(
            db, owner_id=owner, name="Research Helper", section="Research", is_department_lead=False
        )
        await agent_store.update_agent(db, lead.id, section="Engineering")
        await agent_store.update_agent(db, worker.id, section="Engineering")

    await api.put(
        "/team/departments/brief",
        json={"section": "Engineering", "brief": "Ship verified diffs only."},
    )
    await api.put(
        "/team/departments/coordination",
        json={"enabled": True, "mode": "chiefs", "links": [["Engineering", "Research"]]},
    )

    async with sessions() as db:
        team = (await db.execute(select(Team).where(Team.owner_id == owner))).scalar_one()
        lead_row = await db.get(Agent, lead.id)
        text = await team_prompt.build(db, team=team, agent=lead_row, owner_id=owner)

    assert "Shared instructions for Engineering" in text
    assert "Ship verified diffs only." in text
    assert "Research Lead" in text
    # Mode is "chiefs", so non-lead Research Helper should NOT appear in cross-dept peers.
    assert "Research Helper" not in text
    assert "@everyone" in text


async def test_map_dispatch_routes_to_lead_department_and_agent(api, harness, sessions, owner):
    _rt, engine, lead, worker = harness
    await api.post("/team/departments/assign", json={"section": "Ops", "agent_ids": [worker.id]})

    res_everyone = await api.post(
        "/team/map/dispatch",
        json={"text": "@everyone please triage status", "target_kind": "everyone"},
    )
    assert res_everyone.status_code == 202
    assert res_everyone.json()["dispatched"][0]["agent_id"] == lead.id

    res_dept = await api.post(
        "/team/map/dispatch",
        json={"text": "@Ops check logs", "target_kind": "department", "target_section": "Ops"},
    )
    assert res_dept.status_code == 202
    assert res_dept.json()["dispatched"][0]["agent_id"] == worker.id

    await wait_until(lambda: len(engine.contexts) >= 2)


async def test_department_memory_and_defaults_inheritance(api, harness, sessions, owner):
    _rt, _engine, lead, _worker = harness
    await api.post("/team/departments/assign", json={"section": "Design", "agent_ids": [lead.id]})

    mem_put = await api.put(
        "/team/departments/memory",
        json={"section": "Design", "text": "- Primary brand token is --accent.\n- Ignore sk-testsecretkey1234567890abcdef"},
    )
    assert mem_put.status_code == 200
    assert "[redacted]" in mem_put.json()["text"]
    assert "sk-testsecretkey1234567890abcdef" not in mem_put.json()["text"]

    mem_get = await api.get("/team/departments/memory", params={"section": "Design"})
    assert mem_get.status_code == 200
    assert "Primary brand token" in mem_get.json()["text"]

    async with sessions() as db:
        team = (await db.execute(select(Team).where(Team.owner_id == owner))).scalar_one()
        lead_row = await db.get(Agent, lead.id)
        ctx = await team_prompt.build(db, team=team, agent=lead_row, owner_id=owner)
    assert "Shared department memory for Design" in ctx
    assert "Primary brand token" in ctx

    defs = await api.put(
        "/team/departments/defaults",
        json={
            "section": "Design",
            "defaults": {
                "provider": "claude",
                "approval_mode": "accept_edits",
                "soul": "Keep UI layouts airy.",
            },
        },
    )
    assert defs.status_code == 200

    created = await api.post(
        "/agents",
        json={"name": "Design Specialist", "section": "Design"},
    )
    assert created.status_code == 201
    created_body = created.json()
    assert created_body["approval_mode"] == "accept_edits"
    assert created_body["instructions"] == "Keep UI layouts airy."


async def test_general_department_shared_instructions_and_memory(api, harness, sessions, owner):
    _rt, _engine, lead, _worker = harness

    brief_res = await api.put(
        "/team/departments/brief",
        json={"section": "", "brief": "Use concise status reports in General."},
    )
    assert brief_res.status_code == 200
    assert brief_res.json()["briefs"][""]["text"] == "Use concise status reports in General."
    assert "" not in brief_res.json()["sections"]

    mem_put = await api.put(
        "/team/departments/memory",
        json={"section": "", "text": "- General sprint review is Friday 2pm."},
    )
    assert mem_put.status_code == 200
    assert mem_put.json()["section"] == ""

    mem_get = await api.get("/team/departments/memory", params={"section": ""})
    assert mem_get.status_code == 200
    assert "General sprint review" in mem_get.json()["text"]

    async with sessions() as db:
        team = (await db.execute(select(Team).where(Team.owner_id == owner))).scalar_one()
        lead_row = await db.get(Agent, lead.id)
        ctx = await team_prompt.build(db, team=team, agent=lead_row, owner_id=owner)
    assert "Shared instructions for General" in ctx
    assert "Use concise status reports in General." in ctx
    assert "Shared department memory for General" in ctx
    assert "General sprint review" in ctx
