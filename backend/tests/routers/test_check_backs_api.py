"""Cancelling a check-back over HTTP: the card's Cancel button."""
from datetime import timedelta

import pytest
from fastapi import FastAPI
from sqlalchemy import delete, select

from app.db.models import Event
from app.db.models.check_back import CheckBack
from app.routers.check_backs import router as check_backs_router
from app.routers.threads import get_runtime
from app.services import check_backs, thread_store
from tests.routers.test_agents_api import client_for, local_enabled  # noqa: F401
from tests.services.test_memory_log_brief import make_agent  # noqa: F401
from tests.services.thread_harness import cleanup, cli, new_thread, owner, rt, sessions  # noqa: F401


def app_for(rt) -> FastAPI:
    app = FastAPI()
    app.include_router(check_backs_router, prefix="/api/v1")
    app.dependency_overrides[get_runtime] = lambda: rt
    return app


@pytest.fixture
async def api(rt, cli):
    async with client_for(app_for(rt)) as client:
        yield client


@pytest.fixture(autouse=True)
async def check_back_cleanup(sessions, owner):
    yield
    async with sessions() as db:
        await db.execute(delete(CheckBack).where(CheckBack.owner_id == owner))
        await db.commit()


async def waiting(rt, sessions, owner):
    agent = await make_agent(sessions, owner, name="Lead")
    thread = await new_thread(sessions, owner, agent_id=agent.id)
    made = await check_backs.create(rt, thread_id=thread.id, when=thread_store.utcnow() + timedelta(hours=1), note="later")
    return thread, made


async def test_cancel_settles_it_and_shows_the_card(api, rt, sessions, owner):
    thread, made = await waiting(rt, sessions, owner)
    done = await api.post(f"/api/v1/check-backs/{made.id}/cancel")
    assert done.status_code == 200, done.text
    assert done.json()["check_back"]["status"] == "cancelled" and done.json()["check_back"]["id"] == made.id
    async with sessions() as db:
        assert (await db.get(CheckBack, made.id)).status == "cancelled"
        cards = [e.data["status"] for e in (await db.scalars(select(Event).where(
            Event.thread_id == thread.id, Event.type == check_backs.CARD_EVENT).order_by(Event.seq))).all()]
    assert cards == ["pending", "cancelled"]


async def test_a_settled_or_unknown_or_foreign_check_back_is_refused(api, rt, sessions, owner):
    thread, made = await waiting(rt, sessions, owner)
    assert (await api.post(f"/api/v1/check-backs/{made.id}/cancel")).status_code == 200
    again = await api.post(f"/api/v1/check-backs/{made.id}/cancel")
    assert again.status_code == 409 and again.json()["detail"]["error_code"] == "not_waiting"
    assert (await api.post("/api/v1/check-backs/cb_nope/cancel")).status_code == 404
    async with sessions() as db:
        db.add(CheckBack(id="cb_foreign0000000000", owner_id="someone-else", agent_id=1, thread_id=thread.id,
                         note="x", due_at=thread_store.utcnow() + timedelta(hours=1), status="pending"))
        await db.commit()
    assert (await api.post("/api/v1/check-backs/cb_foreign0000000000/cancel")).status_code == 404
    async with sessions() as db:
        await db.execute(delete(CheckBack).where(CheckBack.id == "cb_foreign0000000000"))
        await db.commit()
