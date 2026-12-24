import asyncio
import sys
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.meetings import runtime, speech
from app.routers.meetings import _response
from app.services import meeting_store
from app.services.claude_adapter import ClaudeAdapter
from app.services.engine_registry import capabilities_of
from app.services.provider_adapter import TurnContext


@pytest.mark.asyncio
async def test_stop_interrupts_model_startup_and_reaps_unresponsive_child():
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-c", "import time; time.sleep(60)",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stop = asyncio.Event()
        asyncio.get_running_loop().call_soon(stop.set)
        assert not await asyncio.wait_for(speech.ready(proc, stop), timeout=2)
    finally:
        await asyncio.wait_for(speech.close(proc), 4)
    assert proc.returncode is not None


@pytest.mark.asyncio
async def test_stalled_segment_has_a_deadline(monkeypatch):
    monkeypatch.setattr(speech, "SEGMENT_TIMEOUT", 0.02)
    proc = SimpleNamespace(stdin=SimpleNamespace(write=Mock(), drain=AsyncMock()), stdout=asyncio.StreamReader())
    with pytest.raises(RuntimeError, match="stopped responding"):
        await speech.transcribe(proc, "AAA=")
    with pytest.raises(ValueError):
        await speech.transcribe(proc, "AA==")
    proc.stdin.write.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("confirmed", [False, True])
async def test_closed_meet_tab_finishes_without_losing_last_segment(db_session, tmp_path, monkeypatch, confirmed):
    @asynccontextmanager
    async def session():
        yield db_session

    row = await meeting_store.create(
        db_session, owner_id="owner", agent_id=1, thread_id=1, title="Call",
        url="https://meet.google.com/abc-defg-hij", disclosure="Notice", join_at=None, reply_name=None,
    )
    thread = SimpleNamespace(owner_id="owner", workspace_path=str(tmp_path))
    rt = SimpleNamespace(session=session, owner_id="owner", computers=SimpleNamespace(
        state_dir=lambda: tmp_path, _call=AsyncMock(side_effect=[{"mode": "persistent"}, 1234]),
    ))
    monkeypatch.setattr(runtime.thread_store, "get_thread", AsyncMock(return_value=thread))
    monkeypatch.setattr(runtime, "ready_problem", lambda: None)
    monkeypatch.setattr(runtime, "require_workspace", lambda path: path)
    monkeypatch.setattr(runtime.host_exec, "ensure_allowed", lambda feature: None)
    monkeypatch.setattr(speech, "start", AsyncMock())
    monkeypatch.setattr(speech, "ready", AsyncMock(return_value=True))
    monkeypatch.setattr(speech, "close", AsyncMock())
    transcribe = AsyncMock(return_value="Hi, hello")
    monkeypatch.setattr(speech, "transcribe", transcribe)
    monkeypatch.setattr(runtime, "_spawn", Mock())
    reader = asyncio.StreamReader()
    if confirmed:
        reader.feed_data(b'{"type":"notice"}\n')
    reader.feed_data(b'{"type":"state","state":"live"}\n')
    reader.feed_data(b'{"type":"finishing"}\n')
    reader.feed_data(b'{"type":"audio","pcm":"AAA=","id":1}\n')
    reader.feed_data(b'{"type":"complete"}\n')
    reader.feed_eof()
    stdin = SimpleNamespace(write=Mock(), drain=AsyncMock(side_effect=[None, ConnectionResetError()]), close=Mock())
    proc = SimpleNamespace(stdout=reader, returncode=None, stdin=stdin, wait=AsyncMock(), kill=Mock())
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=proc))
    await asyncio.wait_for(runtime._supervise(rt, row.id), 5)
    await db_session.refresh(row)
    assert row.id not in runtime._stops
    assert not _response(row).stopping
    if confirmed:
        assert row.state == "ended"
        assert row.events[0]["text"] == "Hi, hello"
        assert "Hi, hello" in (tmp_path / row.transcript_path).read_text()
        transcribe.assert_awaited_once()
    else:
        assert row.state == "failed"
        assert not row.events
        transcribe.assert_not_awaited()


@pytest.mark.asyncio
async def test_stop_returns_without_waiting_for_worker_and_retry_is_safe(db_session, monkeypatch):
    row = await meeting_store.create(
        db_session, owner_id="owner", agent_id=1, thread_id=1, title="Call",
        url="https://meet.google.com/abc-defg-hij", disclosure="Notice", join_at=None, reply_name=None,
    )
    await meeting_store.transition(db_session, "owner", row.id, "joining")
    await meeting_store.transition(db_session, "owner", row.id, "live")
    stop = asyncio.Event()
    monkeypatch.setitem(runtime._stops, row.id, stop)
    assert _response(await runtime.cancel(None, row)).stopping
    assert stop.is_set()
    await meeting_store.transition(db_session, "owner", row.id, "ended")
    assert not _response(await runtime.cancel(None, row)).stopping


@pytest.mark.asyncio
async def test_a_meeting_turn_gets_no_claude_tools_even_with_local_tools_on(monkeypatch):
    adapter = ClaudeAdapter()
    seen = {}

    async def attempt(ctx, sink, gate, *, resume, tools, host_tools):
        seen.update(tools=tools, host_tools=host_tools)
        return SimpleNamespace(already_in_use=False, resume=resume)

    monkeypatch.setattr(adapter, "_attempt", attempt)
    monkeypatch.setattr(adapter, "_outcome", lambda ctx, attempt, *, tools: None)
    ctx = TurnContext(
        thread_id=1, turn_id=1, prompt="p", workspace=None, model=None, provider_session_id="s",
        provider_state=None, resume=False, history=AsyncMock(), media_review_only=True, no_tools=True,
    )
    ctx.team = object()  # would otherwise turn the host tools on
    await adapter.run_turn(ctx, None, None)
    assert seen == {"tools": False, "host_tools": False}


def test_meeting_chat_replies_only_on_engines_that_can_run_without_tools():
    claude = ClaudeAdapter()
    assert capabilities_of(claude).tools
    with_tools = SimpleNamespace(capabilities=capabilities_of(claude))
    rt = SimpleNamespace(adapters={"claude": claude, "codex": with_tools})
    assert runtime.replies_supported(rt, "claude")
    assert not runtime.replies_supported(rt, "codex")
    assert not runtime.replies_supported(rt, "missing")
