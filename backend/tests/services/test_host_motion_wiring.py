"""The host motion tools reach the engines as their own MCP server, beside the browser's, and keep their permit gate."""
from pathlib import Path
from types import SimpleNamespace

from app.computers import grants, policy
from app.services import claude_adapter, codex_adapter
from app.services.provider_adapter import TurnContext


def test_turn_context_has_its_own_motion_slot():
    assert "host_motion" in TurnContext.__dataclass_fields__
    assert TurnContext.__dataclass_fields__["host_motion"].default is None
    assert TurnContext.__dataclass_fields__["browser"].default is None


def test_motion_policy_both_spellings():
    for prefix in (policy.COMPUTER_TOOL_PREFIX, policy.MOTION_TOOL_PREFIX):
        assert policy.automatic(prefix + "motion_status", "ask") == ("allowed", "computer_motion_read")
        assert policy.automatic(prefix + "motion_render", "ask") is None  # a card
        assert policy.automatic(prefix + "motion_render", "accept_edits") is None
        assert policy.automatic(prefix + "motion_install", "plan") == ("denied", "plan_mode")
    assert policy.automatic(policy.MOTION_TOOL_PREFIX + "something_else", "ask") is None


def _ctx(tmp_path, with_motion=True):
    motion = SimpleNamespace(grants_dir=grants.private_dir(tmp_path / "g")) if with_motion else None
    return SimpleNamespace(computer=None, browser=None, host_motion=motion, thread_id=1)


def test_claude_permit_goes_to_the_motion_grants_folder(tmp_path):
    ctx = _ctx(tmp_path)
    handle = SimpleNamespace(tool=policy.MOTION_TOOL_PREFIX + "motion_render", request_id="r")
    assert claude_adapter._issue_permit(ctx, handle, {"project": "p", "out": "o.mp4"}) is True
    assert any(Path(ctx.host_motion.grants_dir).iterdir())


def test_claude_motion_call_without_the_server_is_refused(tmp_path):
    handle = SimpleNamespace(tool=policy.MOTION_TOOL_PREFIX + "motion_render", request_id="r")
    assert claude_adapter._issue_permit(_ctx(tmp_path, with_motion=False), handle, {}) is False


def test_codex_knows_the_motion_tool_names():
    assert codex_adapter._MOTION_TOOLS == {"motion_status", "motion_render_status", "motion_read_playbook", "motion_install", "motion_render"}
    assert codex_adapter.MOTION_SERVER == "motion" != codex_adapter.COMPUTER_SERVER
