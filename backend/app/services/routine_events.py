"""In-process pub/sub fanout for live Automations, Runs, Webhooks, and Calendar Call updates."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import contextmanager, suppress
from datetime import UTC, datetime

from app.core import shutdown


class _RoutineEventHub:
    def __init__(self) -> None:
        self._subscribers: dict[str, set[asyncio.Queue[dict]]] = {}

    def publish(self, owner_id: str, kind: str, data: dict | None = None) -> None:
        queues = self._subscribers.get(owner_id)
        if not queues:
            return
        payload = {
            "kind": kind,
            "at": datetime.now(UTC).isoformat(),
            **(data or {}),
        }
        for q in list(queues):
            if q.full():
                with suppress(asyncio.QueueEmpty):
                    q.get_nowait()
            with suppress(asyncio.QueueFull):
                q.put_nowait(payload)

    @contextmanager
    def subscription(self, owner_id: str):
        """Register an owner queue for the lifetime of the streaming response."""
        q: asyncio.Queue[dict] = asyncio.Queue(maxsize=256)
        bucket = self._subscribers.setdefault(owner_id, set())
        bucket.add(q)
        try:
            yield q
        finally:
            bucket.discard(q)
            if not bucket:
                self._subscribers.pop(owner_id, None)

    async def subscribe(self, owner_id: str) -> AsyncIterator[dict]:
        with self.subscription(owner_id) as q:
            while not shutdown.stopping():
                try:
                    yield await asyncio.wait_for(q.get(), timeout=15.0)
                except TimeoutError:
                    yield {"kind": "ping", "at": datetime.now(UTC).isoformat()}


_hub = _RoutineEventHub()


def publish(owner_id: str, kind: str, data: dict | None = None) -> None:
    """Publish a live automation update to SSE listeners for `owner_id`."""
    _hub.publish(owner_id, kind, data)


async def stream_frames(owner_id: str) -> AsyncIterator[str]:
    """Yield SSE text frames for one owner until shutdown or disconnect."""
    with _hub.subscription(owner_id) as q:
        yield f"retry: 3000\nevent: hello\ndata: {json.dumps({'ok': True})}\n\n"
        while not shutdown.stopping():
            try:
                item = await asyncio.wait_for(q.get(), timeout=15.0)
            except TimeoutError:
                yield ": ping\n\n"
                continue
            kind = str(item.get("kind") or "message")
            yield f"event: {kind}\ndata: {json.dumps(item, default=str)}\n\n"
