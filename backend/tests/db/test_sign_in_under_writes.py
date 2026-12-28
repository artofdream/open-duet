"""Signing in while something else writes. The request reads the owner, then
spends a while on the passphrase; a write by anyone else in that gap must not
fail the sign-in with "database is locked"."""

from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.auth import store
from app.db.engine import create_app_async_engine
from app.db.models.auth import AuthSession


async def test_a_session_is_created_after_another_write_since_the_request_began_reading():
    engine = create_app_async_engine()
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    labels = ["sign-in-under-writes", "the-other-writer"]
    try:
        async with sessions() as db:
            await store.get_owner(db)  # the request's read transaction is now open
            async with sessions() as other:
                await store.create_session(other, kind="browser", label=labels[1], scopes="chat")
            token, record = await store.create_session(db, kind="browser", label=labels[0], scopes="chat")
        assert token and record.id
    finally:
        async with sessions() as db:
            await db.execute(delete(AuthSession).where(AuthSession.label.in_(labels)))
            await db.commit()
        await engine.dispose()
