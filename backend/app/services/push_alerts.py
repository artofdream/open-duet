"""Push alerts for paired phones that asked for them.

A check every few seconds reads what the database already records (a tool call
waiting for approval, a finished or failed turn) and sends a generic alert
through the Expo push service. An alert holds no title, prompt, tool input or
file name, only a fixed sentence and the id of the conversation to open.
Nothing is sent, and nothing outside this server is contacted, until a phone
registers. Delivery is best effort: a send that keeps failing is given up
after `OVERLAP`.
"""

import asyncio
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import httpx
from sqlalchemy import delete, select

from app.db.models import Approval, AuthSession, Thread, Turn
from app.db.models.push import PushDevice
from app.db.transactions import begin_write

logger = logging.getLogger(__name__)

EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send"
INTERVAL_SECONDS = 5
# How far back a check looks again, so a slow commit or a failed send is not lost.
OVERLAP = timedelta(minutes=2)
SENT_KEPT = 200
BATCH = 100
TITLE = "Suparagent"
BODIES = {
    "approval": "An agent is waiting for your approval.",
    "finished": "A reply is ready.",
    "failed": "A task stopped with an error.",
}


@dataclass(frozen=True)
class Alert:
    key: str
    kind: str
    thread_id: int
    room_id: int | None
    at: datetime

    def message(self, token: str) -> dict:
        data = {"kind": self.kind, "threadId": self.thread_id}
        if self.room_id is not None:
            data["roomId"] = self.room_id
        return {"to": token, "title": TITLE, "body": BODIES[self.kind], "data": data,
                "sound": "default", "priority": "high", "channelId": "attention"}


async def register(db, session_id: int, token: str) -> None:
    await begin_write(db)
    # The same phone paired again keeps its token: the older row goes.
    await db.execute(delete(PushDevice).where(
        PushDevice.token == token, PushDevice.session_id != session_id))
    device = (await db.execute(
        select(PushDevice).where(PushDevice.session_id == session_id))).scalar_one_or_none()
    now = datetime.now(UTC)
    if device is None:
        db.add(PushDevice(session_id=session_id, token=token, registered_at=now,
                          checked_at=now, sent=[]))
    else:
        device.token = token
    await db.commit()


async def unregister(db, session_id: int) -> None:
    await begin_write(db)
    await db.execute(delete(PushDevice).where(PushDevice.session_id == session_id))
    await db.commit()


async def is_registered(db, session_id: int) -> bool:
    return (await db.execute(
        select(PushDevice.id).where(PushDevice.session_id == session_id))).first() is not None


async def _alerts(db, owner_id: str, since: datetime) -> list[Alert]:
    """What has happened since `since` that a person would want to know."""
    found: list[Alert] = []
    waiting = await db.execute(
        select(Approval.id, Approval.created_at, Thread.id, Thread.room_id)
        .join(Thread, Thread.id == Approval.thread_id)
        .where(Thread.owner_id == owner_id, Approval.status == "pending",
               Approval.created_at >= since))
    found += [Alert(f"a{approval}", "approval", thread, room, at)
              for approval, at, thread, room in waiting]
    # Only turns a person started in their own conversations: routines, webhooks and
    # agents talking to each other would be noise. A stop the person asked for is not news.
    ended = await db.execute(
        select(Turn.id, Turn.finished_at, Turn.status, Thread.id, Thread.room_id)
        .join(Thread, Thread.id == Turn.thread_id)
        .where(Thread.owner_id == owner_id, Thread.kind == "chat",
               Turn.status.in_(("succeeded", "failed", "interrupted")),
               Turn.origin.is_(None) | (Turn.origin == "person"),
               Turn.finished_at >= since))
    found += [Alert(f"t{turn}", "finished" if status == "succeeded" else "failed", thread, room, at)
              for turn, at, status, thread, room in ended]
    return sorted(found, key=lambda alert: alert.at)


async def _post(client: httpx.AsyncClient, messages: list[dict]) -> list[dict] | None:
    """Expo's ticket for each message, or None when the batch was not accepted."""
    try:
        response = await client.post(EXPO_PUSH_URL, json=messages)
        response.raise_for_status()
        tickets = response.json()["data"]
        return tickets if isinstance(tickets, list) and len(tickets) == len(messages) else None
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
        # The type only: the request holds push tokens.
        logger.warning("push alerts could not be sent (%s)", type(error).__name__)
        return None


async def tick(sessions, owner_id: str, *, client: httpx.AsyncClient | None = None) -> int:
    """Send what each registered phone has not heard yet. Returns how many were accepted."""
    now = datetime.now(UTC)
    async with sessions() as db:
        rows = (await db.execute(
            select(PushDevice, AuthSession.revoked_at, AuthSession.expires_at)
            .outerjoin(AuthSession, AuthSession.id == PushDevice.session_id))).all()
        if not rows:
            return 0
        live, dead = [], []
        for device, revoked_at, expires_at in rows:
            if expires_at is None or revoked_at is not None or expires_at <= now:
                dead.append(device.id)
            else:
                live.append(device)
        outbox: list[tuple[int, str, Alert]] = []
        for device in live:
            since = max(device.registered_at, device.checked_at - OVERLAP)
            already = set(device.sent or [])
            outbox += [(device.id, device.token, alert)
                       for alert in await _alerts(db, owner_id, since) if alert.key not in already]

    accepted: dict[int, list[str]] = {}
    failed: set[int] = set()
    count = 0
    if outbox:
        own = client is None
        client = client or httpx.AsyncClient(timeout=10)
        try:
            for start in range(0, len(outbox), BATCH):
                batch = outbox[start:start + BATCH]
                tickets = await _post(client, [alert.message(token) for _, token, alert in batch])
                if tickets is None:
                    failed.update(device for device, _, _ in batch)
                    continue
                for (device, _, alert), ticket in zip(batch, tickets):
                    ticket = ticket if isinstance(ticket, dict) else {}
                    accepted.setdefault(device, []).append(alert.key)
                    if ticket.get("status") == "ok":
                        count += 1
                    elif (ticket.get("details") or {}).get("error") == "DeviceNotRegistered":
                        dead.append(device)
        finally:
            if own:
                await client.aclose()

    async with sessions() as db:
        await begin_write(db)
        if dead:
            await db.execute(delete(PushDevice).where(PushDevice.id.in_(dead)))
        for device in (await db.execute(
                select(PushDevice).where(PushDevice.id.in_([d.id for d in live])))).scalars():
            device.sent = [*(device.sent or []), *accepted.get(device.id, [])][-SENT_KEPT:]
            # A failed send keeps the old mark, so the next check looks there again.
            if device.id not in failed or now - device.checked_at > OVERLAP:
                device.checked_at = now
        await db.commit()
    return count


async def run_check(sessions, owner_id: str) -> None:
    try:
        await tick(sessions, owner_id)
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 - an alert must never disturb the server
        logger.exception("the push alert check failed")
