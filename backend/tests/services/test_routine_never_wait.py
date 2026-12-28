"""A routine set to never wait refuses what would need a card, at once, and keeps the engine in its sandbox."""

from types import SimpleNamespace

from app.schemas.routine import RoutineCreateRequest, RoutineUpdateRequest
from app.services import codex_adapter, tool_policy
from app.services.provider_adapter import DENY_BY_SOURCE


def test_new_routines_never_wait_and_an_update_leaves_it_alone_unless_asked():
    assert RoutineCreateRequest(agent_id=1, name="n", prompt="p").never_wait is True
    assert "never_wait" not in RoutineUpdateRequest(name="x").model_dump(exclude_unset=True)


def test_codex_runs_in_its_sandbox_without_asking():
    policy = codex_adapter.codex_policy("ask", True, never_wait=True)
    assert policy.approval == codex_adapter.SANDBOX_WITHOUT_ASKING
    assert (policy.sandbox, policy.sandbox_type) == ("workspace-write", "workspaceWrite")
    assert policy.approval["granular"]["sandbox_approval"] is False


def test_never_wait_does_not_loosen_plan_tools_off_or_a_computer():
    for args in (("plan", True), ("ask", False), ("ask", True, True)):
        assert codex_adapter.codex_policy(*args, never_wait=True) == codex_adapter.codex_policy(*args)


def test_the_echoed_policy_must_keep_every_restriction():
    wanted = codex_adapter.SANDBOX_WITHOUT_ASKING
    echoed = {"granular": {**wanted["granular"], "skill_approval": False}}
    assert codex_adapter.same_approval_policy(echoed, wanted)
    loose = {"granular": {**wanted["granular"], "sandbox_approval": True}}
    assert not codex_adapter.same_approval_policy(loose, wanted)
    assert not codex_adapter.same_approval_policy("never", wanted)
    assert codex_adapter.same_approval_policy("untrusted", "untrusted")


def test_only_file_writes_inside_the_workspace_count_as_workspace_edits(tmp_path):
    run = SimpleNamespace(ctx=SimpleNamespace(workspace=str(tmp_path)))
    assert tool_policy.workspace_edit("Write", run, {"file_path": str(tmp_path / "a.txt")})
    assert not tool_policy.workspace_edit("Write", run, {"file_path": "/etc/hosts"})
    assert not tool_policy.workspace_edit("Bash", run, {"command": "ls"})
    assert "held back" in DENY_BY_SOURCE["routine_never_wait"]
