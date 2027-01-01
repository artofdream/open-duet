"""/api/v1/knowledge-base: owner or admin only, exact shapes, caps as 422, other owners' entries are 404."""
import pytest
from fastapi import FastAPI
from sqlalchemy import delete

from app.db.models import KnowledgeEntry
from app.routers.agents import get_runtime as agents_runtime
from app.routers.agents import router as agents_router
from app.routers.knowledge_base import router as kb_router
from app.services import knowledge_base as kb
from tests.routers.test_agents_api import agent_cleanup, client_for, local_enabled  # noqa: F401
from tests.routers.test_agents_manage_api import ADMIN, PHONE, AsPrincipal, made
from tests.services.thread_harness import cleanup, cli, owner, rt, sessions  # noqa: F401

URL = "/api/v1/knowledge-base"


def app_as(rt, principal=None) -> FastAPI:
    app = FastAPI()
    app.include_router(agents_router, prefix="/api/v1")
    app.include_router(kb_router, prefix="/api/v1")
    app.dependency_overrides[agents_runtime] = lambda: rt
    app.add_middleware(AsPrincipal, principal=principal)
    return app


@pytest.fixture
async def client(rt, cli, sessions, owner):
    async with client_for(app_as(rt)) as c:
        yield c
    async with sessions() as db:
        await db.execute(delete(KnowledgeEntry).where(KnowledgeEntry.owner_id == owner))
        await db.commit()


@pytest.fixture
async def phone_client(rt, cli):
    async with client_for(app_as(rt, PHONE)) as c:
        yield c


async def test_add_list_edit_delete_round_trip(client):
    agent = await made(client)
    added = await client.post(URL, json={"title": "Hours", "body": "9 to 5", "all_agents": False, "agent_ids": [agent["id"]]})
    assert added.status_code == 201, added.text
    entry = added.json()
    assert entry["agent_ids"] == [agent["id"]] and entry["all_agents"] is False
    listed = (await client.get(URL)).json()
    assert [e["id"] for e in listed["entries"]] == [entry["id"]]
    assert listed["max_body"] == kb.BODY_MAX and listed["max_entries"] == kb.ENTRY_MAX
    changed = await client.put(f"{URL}/{entry['id']}", json={"title": "Hours", "body": "10 to 6"})
    assert changed.json()["body"] == "10 to 6" and changed.json()["all_agents"] is True and changed.json()["agent_ids"] == []
    assert (await client.delete(f"{URL}/{entry['id']}")).status_code == 204
    assert (await client.get(URL)).json()["entries"] == []
    assert (await client.delete(f"{URL}/{entry['id']}")).status_code == 404
    assert (await client.put(f"{URL}/{entry['id']}", json={"title": "a", "body": "b"})).status_code == 404


async def test_caps_and_unknown_agents_are_422(client):
    too_big = await client.post(URL, json={"title": "t", "body": "x" * (kb.BODY_MAX + 1)})
    assert too_big.status_code == 422 and too_big.json()["detail"]["error_code"] == "knowledge_body_too_long"
    bad = await client.post(URL, json={"title": "t", "body": "b", "all_agents": False, "agent_ids": [987654321]})
    assert bad.status_code == 422 and bad.json()["detail"]["error_code"] == "knowledge_unknown_agent"
    assert (await client.post(URL, json={"title": "t", "body": "b", "extra": 1})).status_code == 422


async def test_a_phone_without_admin_cannot_use_it(phone_client):
    for call in (phone_client.get(URL), phone_client.post(URL, json={"title": "t", "body": "b"}),
                 phone_client.delete(f"{URL}/1")):
        assert (await call).status_code == 403
