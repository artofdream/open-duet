"""request_sign_in: one card, only in a chat a person started, naming only the site."""
import contextlib
from types import SimpleNamespace

import pytest

from app import memory_mcp_server
from app.computers import local_browser
from app.services import memory_bridge, sign_in_request, tool_policy

AGENT = SimpleNamespace(owner_id="o", archived_at=None, name="Web assistant")


def make(*, origin="person", room_id=None, computer=None, browser=object(), chrome=None, mode="ask", **extra):
    events = []

    async def emit(name, data):
        events.append((name, data))

    class Db:
        async def get(self, model, _):
            return SimpleNamespace(origin=origin) if model.__name__ == "Turn" else SimpleNamespace(room_id=room_id)

    @contextlib.asynccontextmanager
    async def session():
        yield Db()

    run = SimpleNamespace(turn_id=4, thread_id=2, agent_id=9, recorder=SimpleNamespace(emit=emit),
                          ctx=SimpleNamespace(approval_mode=mode, computer=computer, browser=browser, chrome_launch=chrome),
                          **extra)
    return SimpleNamespace(owner_id="o", session=session), run, events


async def test_the_card_keeps_the_login_page_without_tokens_or_credentials():
    rt, run, events = make()
    result = await sign_in_request.call(rt, run, AGENT, {"site": "https://user:pw@shop.example.com/login?token=secret"})
    assert result["state"] == "pending"
    (name, data), = events
    assert name == "signin.requested" and data["site"] == "https://shop.example.com/login" and data["place"] == "browser"
    assert "secret" not in str(data) and "pw" not in str(data)


@pytest.mark.parametrize("kwargs,args,place", [
    ({"computer": SimpleNamespace(kind="desktop")}, {}, "computer"),
    ({"chrome": object()}, {"browser": "chrome"}, "chrome"),
])
async def test_the_place_is_the_browser_the_turn_has(kwargs, args, place):
    rt, run, events = make(**kwargs)
    await sign_in_request.call(rt, run, AGENT, {"site": "example.com", **args})
    assert events[0][1]["place"] == place


@pytest.mark.parametrize("kwargs", [
    {"routine_run_id": 1}, {"uninterrupted_access": True}, {"no_approval_cards": True}, {"origin": "check_back"}, {"room_id": 3},
])
async def test_an_unattended_turn_is_told_to_report_and_gets_no_card(kwargs):
    rt, run, events = make(**kwargs)
    result = await sign_in_request.call(rt, run, AGENT, {"site": "example.com"})
    assert result["code"] == "unattended" and not events


@pytest.mark.parametrize("kwargs,args,code", [
    ({}, {"site": "file:///etc/passwd"}, "invalid_input"),
    ({}, {"site": "localhost"}, "invalid_input"),
    ({"browser": None}, {"site": "example.com"}, "no_browser"),
    ({}, {"site": "example.com", "browser": "chrome"}, "no_browser"),
    ({"mode": "plan"}, {"site": "example.com"}, "plan_mode"),
])
async def test_refusals(kwargs, args, code):
    rt, run, events = make(**kwargs)
    result = await sign_in_request.call(rt, run, AGENT, args)
    assert result["code"] == code and not events


def test_the_tool_is_offered_and_allowed_without_an_approval_card():
    assert "request_sign_in" in memory_bridge.TOOLS
    assert "request_sign_in" in {t["name"] for t in memory_mcp_server.TOOLS}
    assert memory_bridge.is_memory_call(server="memory", tool="request_sign_in", raw={"site": "x.com", "browser": "agent"})
    run = SimpleNamespace(ctx=SimpleNamespace())
    assert tool_policy.automatic("mcp__memory__request_sign_in", "ask", run, {})[0] == "allowed"


def test_the_sign_in_window_uses_the_agents_own_profile_and_closes_before_its_turn(tmp_path, monkeypatch):
    launched, stopped = [], []
    monkeypatch.setattr(local_browser, "_ensure_locked", lambda state, agent, url, **kw: launched.append((url, kw)) or 1)
    monkeypatch.setattr(local_browser, "_stop_locked", lambda state, agent: False)
    local_browser.open_sign_in_browser(tmp_path, 9, "https://example.com")
    assert launched == [("https://example.com", {"agent_profile": True})]

    monkeypatch.setattr(local_browser, "_stop_record", lambda folder, name: stopped.append(name))
    folder = tmp_path / "browser-9"
    folder.mkdir()
    local_browser.close_sign_in_browser(tmp_path, 9)
    (folder / local_browser.UI_CDP_FILE).write_text('{"profile": "persistent"}')
    local_browser.close_sign_in_browser(tmp_path, 9)
    assert not stopped  # the person's ordinary panel browser is left open
    (folder / local_browser.UI_CDP_FILE).write_text('{"profile": "agent"}')
    local_browser.close_sign_in_browser(tmp_path, 9)
    assert stopped == [local_browser.UI_CDP_FILE]
