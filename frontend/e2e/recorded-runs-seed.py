"""Stores one finished turn with two tool calls on a thread, the way an adapter stores them (no engine runs).

Used by e2e/recorded-runs.mjs:  python e2e/recorded-runs-seed.py <thread_id>
"""

import asyncio
import sys

from sqlalchemy.ext.asyncio import async_sessionmaker

from app.db.engine import create_app_async_engine
from app.services import thread_store as store

PROMPT = 'Write "notes.md" with a short plan, then copy it to "backup.md".'


async def main(thread_id: int) -> None:
    engine = create_app_async_engine()
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with sessions() as db:
            turn = await store.start_turn(db, thread_id, PROMPT)
        async with sessions() as db:
            write = {"file_path": "notes.md", "content": "# Plan\n1. Start\n2. Finish\n", "description": "Write the plan"}
            await store.append_event(db, thread_id, "tool.started", {"call_id": "w1", "name": "Write", "summary": "Write", "input": write}, turn_id=turn.id)
            await store.append_event(db, thread_id, "tool.completed", {"call_id": "w1", "ok": True, "output": "created", "truncated": False}, turn_id=turn.id)
            copy = {"command": "cp notes.md backup.md", "description": "Copy the plan"}
            await store.append_event(db, thread_id, "tool.started", {"call_id": "b1", "name": "Bash", "summary": "Bash", "input": copy}, turn_id=turn.id)
            await store.append_event(db, thread_id, "tool.completed", {"call_id": "b1", "ok": True, "output": "", "truncated": False}, turn_id=turn.id)
        async with sessions() as db:
            await store.finish_turn(db, turn.id, turn.owner_token, status="succeeded", result="Wrote notes.md and copied it to backup.md.",
                                    event_type="turn.completed", event_data={})
    finally:
        await engine.dispose()


asyncio.run(main(int(sys.argv[1])))
