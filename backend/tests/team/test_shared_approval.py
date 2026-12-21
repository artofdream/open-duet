"""Shared cards must carry the thread ID consumed by their decision endpoint."""

import httpx
import pytest
from fastapi import FastAPI, Request
from sqlalchemy import select

from app.auth.middleware import set_principal
from app.auth.policy import Principal
from app.db.models import AgentJob, RoomMember
from app.routers import inbox, rooms, team, threads
from app.services import thread_store
from app.services.local_access_policy import require_local_access
from tests.services.thread_harness import cleanup, new_thread, owner, sessions  # noqa: F401
from tests.team.test_collaboration import harness  # noqa: F401


@pytest.mark.parametrize("surface", ["room", "team", "thread", "inbox"])
@pytest.mark.parametrize("decision, status", [("allow", "allowed"), ("deny", "denied")])
async def test_approval_decisions(surface, decision, status, harness, sessions, owner):
    rt, _, lead, worker = harness
    app = FastAPI()
    for module in (rooms, team, threads, inbox):
        app.include_router(module.router, prefix="/api/v1")
        app.dependency_overrides[module.get_runtime] = lambda: rt
    app.dependency_overrides[require_local_access] = lambda: None

    @app.middleware("http")
    async def member(request: Request, call_next):
        if request.headers.get("X-Test-No-Approval-Permission"):
            set_principal(request.scope, Principal("browser", scopes=("chat",), permissions=()))
        return await call_next(request)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test/api/v1/") as api:
        requester = await rt.create_thread(agent_id=lead.id)
        assignee = await rt.create_thread(agent_id=worker.id)
        outside = await new_thread(sessions, owner + "-other")
        if surface == "room":
            response = await api.post("rooms", json={"name": "Desk", "member_ids": [lead.id, worker.id]})
            assert response.status_code == 201, response.text
            room_id = response.json()["id"]
            async with sessions() as db:
                row = await db.scalar(select(RoomMember).where(RoomMember.room_id == room_id, RoomMember.agent_id == worker.id))
                row.member_thread_id = assignee.id
                await db.commit()
            listing = f"rooms/{room_id}/approvals"

        async with sessions() as db:
            turn = await thread_store.start_turn(db, assignee.id, "fixture", owner_instance="test")
            approval = await thread_store.create_approval(
                db, thread_id=assignee.id, turn_id=turn.id, request_id="fixture",
                tool="Write", input={}, summary="Fixture only", kind="file_write", owner_token=turn.owner_token,
            )
            if surface == "team":
                job = AgentJob(
                    owner_id=owner, requester_agent_id=lead.id, requester_thread_id=requester.id,
                    requester_turn_id=turn.id, assignee_agent_id=worker.id,
                    assignee_thread_id=assignee.id, assignee_turn_id=turn.id,
                    brief="Fixture only", brief_hash="fixture", status="needs_input",
                )
                db.add(job)
                await db.commit()
                listing = f"team/jobs/{job.id}"
        if surface == "thread":
            listing = f"threads/{assignee.id}/approvals?status=pending"
        if surface != "inbox":
            response = await api.get(listing)
            assert response.status_code == 200, response.text
            result = response.json()
            [card] = result["approvals"] if surface == "team" else result
            assert card["thread_id"] == assignee.id
            assert card["turn_id"] == turn.id
            assert card["id"] == approval.id
            answer = f"threads/{card['thread_id']}/approvals/{card['id']}"
        else:
            answer = f"inbox/approval:{approval.id}/approve"

        assert (await api.post(answer, json={"decision": decision}, headers={"X-Test-No-Approval-Permission": "1"})).status_code == 403
        if surface != "inbox":
            for unrelated_id in (requester.id, outside.id):
                mismatch = f"threads/{unrelated_id}/approvals/{approval.id}"
                assert (await api.post(mismatch, json={"decision": decision})).status_code == 404
        response = await api.post(answer, json={"decision": decision})
        assert response.status_code == 200, response.text
        assert response.json()["decision"] == decision
        async with sessions() as db:
            assert (await thread_store.get_approval(db, approval.id)).status == status
        assert (await api.post(answer, json={"decision": decision})).status_code == 409
