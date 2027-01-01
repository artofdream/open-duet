"""Push alerts (app/services/push_alerts.py): only a paired device can turn them on, they say nothing
about the conversation, none is sent twice, and a revoked phone is never sent to."""

import json
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import delete, select

from app.db.models import Approval, PushDevice, Thread, Turn
from app.services import push_alerts
from tests.auth.test_auth_api import (  # noqa: F401
    app,
    auth_settings,
    client,
    factory,
    login,
    pairing_code,
    set_owner,
)

OWNER = "od_push_owner"
TOKEN = "ExponentPushToken[abc-123]"


@pytest.fixture(autouse=True)
async def clean(factory):
    async def wipe():
        async with factory() as db:
            await db.execute(delete(PushDevice))
            for model in (Approval, Turn):
                await db.execute(delete(model).where(
                    model.thread_id.in_(select(Thread.id).where(Thread.owner_id == OWNER))))
            await db.execute(delete(Thread).where(Thread.owner_id == OWNER))
            await db.commit()

    await wipe()
    yield
    await wipe()


async def phone_headers(owner, phone):
    code = await pairing_code(owner, (await login(owner))["csrf_token"], scope="chat")
    token = (await phone.post("/api/v1/auth/pair", json={"code": code})).json()["token"]
    return {"Authorization": f"Bearer {token}"}


async def finished_turn(factory, *, status="succeeded", origin="person", kind="chat", seq=1):
    async with factory() as db:
        thread = Thread(owner_id=OWNER, provider="claude", title="A secret title", kind=kind)
        db.add(thread)
        await db.flush()
        db.add(Turn(thread_id=thread.id, seq=seq, prompt_text="a secret prompt", status=status,
                    origin=origin, result="a secret result", finished_at=datetime.now(UTC)))
        await db.commit()
        return thread.id


def expo(sent, ticket=None, status=200):
    def handle(request):
        messages = json.loads(request.content)
        sent.extend(messages)
        return httpx.Response(status, json={"data": [ticket or {"status": "ok"} for _ in messages]})

    return httpx.AsyncClient(transport=httpx.MockTransport(handle))


async def test_only_a_paired_device_can_register(app, factory):
    await set_owner(factory)
    async with client(app) as owner, client(app) as phone:
        csrf = (await login(owner))["csrf_token"]
        browser = await owner.put("/api/v1/push/device", json={"token": TOKEN},
                                  headers={"X-CSRF-Token": csrf})
        assert browser.status_code == 409
        headers = await phone_headers(owner, phone)
        bad = await phone.put("/api/v1/push/device", json={"token": "https://x"}, headers=headers)
        assert bad.status_code == 422
        assert (await phone.get("/api/v1/push/device", headers=headers)).json() == {"enabled": False}
        assert (await phone.put("/api/v1/push/device", json={"token": TOKEN}, headers=headers)).status_code == 204
        assert (await phone.get("/api/v1/push/device", headers=headers)).json() == {"enabled": True}
        assert (await phone.delete("/api/v1/push/device", headers=headers)).status_code == 204
        assert (await phone.get("/api/v1/push/device", headers=headers)).json() == {"enabled": False}


async def test_alerts_are_generic_sent_once_and_stop_on_revocation(app, factory):
    await set_owner(factory)
    sent = []
    async with client(app) as owner, client(app) as phone, expo(sent) as out:
        headers = await phone_headers(owner, phone)
        await finished_turn(factory)  # before registering: never sent
        assert await push_alerts.tick(factory, OWNER, client=out) == 0
        await phone.put("/api/v1/push/device", json={"token": TOKEN}, headers=headers)
        async with factory() as db:
            device = (await db.execute(select(PushDevice))).scalar_one()
            device.registered_at = datetime.now(UTC) - timedelta(seconds=1)
            await db.execute(delete(Turn).where(
                Turn.thread_id.in_(select(Thread.id).where(Thread.owner_id == OWNER))))
            await db.commit()

        done = await finished_turn(factory)
        failed = await finished_turn(factory, status="failed")
        for quiet in ({"status": "cancelled"}, {"origin": "routine"}, {"kind": "job"}):
            await finished_turn(factory, **quiet)
        assert await push_alerts.tick(factory, OWNER, client=out) == 2
        assert [(m["data"]["kind"], m["data"]["threadId"]) for m in sent] == [
            ("finished", done), ("failed", failed)]
        assert "secret" not in json.dumps(sent)
        assert await push_alerts.tick(factory, OWNER, client=out) == 0

        await phone.post("/api/v1/auth/logout", headers=headers)
        await finished_turn(factory)
        assert await push_alerts.tick(factory, OWNER, client=out) == 0
        async with factory() as db:
            assert (await db.execute(select(PushDevice))).first() is None


async def test_a_pending_approval_is_announced_and_a_failed_send_is_retried(app, factory):
    await set_owner(factory)
    sent = []
    async with client(app) as owner, client(app) as phone:
        headers = await phone_headers(owner, phone)
        await phone.put("/api/v1/push/device", json={"token": TOKEN}, headers=headers)
        thread = await finished_turn(factory, status="running")
        async with factory() as db:
            turn = (await db.execute(select(Turn).where(Turn.thread_id == thread))).scalar_one()
            db.add(Approval(id="push-test", thread_id=thread, turn_id=turn.id, request_id="r",
                            tool="Bash", input={"command": "a secret command"},
                            created_at=datetime.now(UTC)))
            await db.commit()
        async with expo([], status=500) as broken:
            assert await push_alerts.tick(factory, OWNER, client=broken) == 0
        async with expo(sent) as out:
            assert await push_alerts.tick(factory, OWNER, client=out) == 1
        assert sent[0]["data"] == {"kind": "approval", "threadId": thread}
        assert "secret" not in json.dumps(sent)


async def test_a_token_expo_no_longer_knows_is_forgotten(app, factory):
    await set_owner(factory)
    gone = {"status": "error", "details": {"error": "DeviceNotRegistered"}}
    async with client(app) as owner, client(app) as phone, expo([], ticket=gone) as out:
        headers = await phone_headers(owner, phone)
        await phone.put("/api/v1/push/device", json={"token": TOKEN}, headers=headers)
        await finished_turn(factory)
        await push_alerts.tick(factory, OWNER, client=out)
        assert (await phone.get("/api/v1/push/device", headers=headers)).json() == {"enabled": False}
