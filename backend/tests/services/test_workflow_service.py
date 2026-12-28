import pytest
from app.services.workflow_service import (
    WorkflowService,
    evaluate_condition,
    render_template,
    resolve_context_target,
)


class FailedTurnRuntime:
    def __init__(self, db, owner_id):
        self.db = db
        self.owner_id = owner_id

    async def create_thread(self, **kwargs):
        from app.db.models.thread import Thread

        thread = Thread(owner_id=self.owner_id, provider="test")
        self.db.add(thread)
        await self.db.flush()
        return thread

    async def send_turn(self, thread_id, prompt, **kwargs):
        from app.db.models.turn import Turn

        turn = Turn(thread_id=thread_id, seq=1, prompt_text=prompt, status="failed", error="engine failed")
        self.db.add(turn)
        await self.db.flush()
        return turn


def test_render_template():
    context = {
        "input": {"customer": "Alice", "priority": "urgent"},
        "steps": {
            "triage": {"output": "Issue is high priority server outage"},
            "empty_step": {"output": ""},
        },
    }
    assert (
        render_template("Hello {{input.customer}}, your ticket is {{input.priority}}.", context)
        == "Hello Alice, your ticket is urgent."
    )
    assert (
        render_template("Report: {{steps.triage.output}}", context)
        == "Report: Issue is high priority server outage"
    )
    # Unresolved variable left as is
    assert render_template("Check {{unknown.field}}", context) == "Check {{unknown.field}}"


def test_evaluate_condition():
    # contains
    assert evaluate_condition("server outage detected", "contains", "outage")
    assert not evaluate_condition("normal operation", "contains", "outage")

    # not_contains
    assert evaluate_condition("normal operation", "not_contains", "error")
    assert not evaluate_condition("error code 500", "not_contains", "error")

    # equals & not_equals
    assert evaluate_condition("urgent", "equals", "URGENT")
    assert not evaluate_condition("low", "equals", "urgent")
    assert evaluate_condition("low", "not_equals", "high")

    # regex
    assert evaluate_condition("Order #12345 approved", "matches_regex", r"#\d+")
    assert not evaluate_condition("No numbers here", "matches_regex", r"#\d+")

    # is_empty & is_not_empty
    assert evaluate_condition("", "is_empty", "")
    assert evaluate_condition("   ", "is_empty", "")
    assert evaluate_condition("content", "is_not_empty", "")
    assert not evaluate_condition("", "is_not_empty", "")


def test_resolve_context_target():
    context = {"steps": {"step1": {"output": "done", "meta": {"code": 200}}}}
    assert resolve_context_target(context, "steps.step1.output") == "done"
    assert resolve_context_target(context, "steps.step1.meta.code") == 200
    assert resolve_context_target(context, "steps.nonexistent") is None


@pytest.mark.asyncio
async def test_workflow_crud_and_branching(db_session, user_id):
    owner = user_id
    db = db_session

    # Create workflow with action -> condition -> approval -> action branches
    wf_data = {
        "name": "Incident Triage Workflow",
        "description": "Triages issues, branches on severity, and gates on approval",
        "trigger_type": "manual",
        "steps": [
            {
                "id": "step_triage",
                "type": "action",
                "name": "Analyze issue",
                "agent_id": 1,
                "prompt": "Analyze issue: {{input.issue}}",
                "next_step_id": "step_check_severity",
            },
            {
                "id": "step_check_severity",
                "type": "condition",
                "name": "Check severity",
                "target": "steps.step_triage.output",
                "operator": "contains",
                "value": "critical",
                "if_true": "step_approval_gate",
                "if_false": "step_standard_response",
            },
            {
                "id": "step_approval_gate",
                "type": "approval",
                "name": "Approve escalation",
                "prompt": "Please review escalation for: {{input.issue}}",
                "timeout_minutes": 30,
                "on_approve": "step_escalate",
                "on_reject": "step_cancel_notice",
            },
            {
                "id": "step_standard_response",
                "type": "action",
                "name": "Standard response",
                "agent_id": 1,
                "prompt": "Send standard reply",
                "next_step_id": None,
            },
            {
                "id": "step_escalate",
                "type": "action",
                "name": "Escalate incident",
                "agent_id": 2,
                "prompt": "Escalate critical issue to on-call",
                "next_step_id": None,
            },
            {
                "id": "step_cancel_notice",
                "type": "end",
                "name": "Reject notice",
                "status": "failed",
                "message": "Escalation rejected by operator",
            },
        ],
    }
    wf = await WorkflowService.create_workflow(db, owner, wf_data)
    assert wf.id is not None
    assert wf.name == "Incident Triage Workflow"

    # 1. Run with non-critical issue -> should branch to standard_response and complete
    run1 = await WorkflowService.start_run(
        db, owner, wf.id, input_data={"issue": "low priority login delay"}
    )
    assert run1.status == "completed"
    assert "step_standard_response" in run1.step_states
    assert "step_approval_gate" not in run1.step_states

    # 2. Run with critical issue -> should branch to approval gate and pause
    run2 = await WorkflowService.start_run(
        db, owner, wf.id, input_data={"issue": "critical database crash"}
    )
    assert run2.status == "waiting_approval"
    assert run2.pending_approval is not None
    assert run2.pending_approval["step_id"] == "step_approval_gate"
    assert "critical database crash" in run2.pending_approval["prompt"]

    # Approve run2 -> should advance to escalate and complete
    run2_res = await WorkflowService.resolve_approval(
        db, owner, run2.id, decision="approve", notes="Approved by lead"
    )
    assert run2_res.status == "completed"
    assert "step_escalate" in run2_res.step_states
    assert run2_res.step_states["step_approval_gate"]["decision"] == "approved"

    # 3. Run with critical issue -> reject approval gate -> should branch to step_cancel_notice
    run3 = await WorkflowService.start_run(
        db, owner, wf.id, input_data={"issue": "critical payment issue"}
    )
    assert run3.status == "waiting_approval"
    run3_rej = await WorkflowService.resolve_approval(
        db, owner, run3.id, decision="reject", notes="Not a real incident"
    )
    assert run3_rej.status == "failed"
    assert run3_rej.error == "Escalation rejected by operator"

    # Update workflow
    updated = await WorkflowService.update_workflow(
        db, owner, wf.id, {"name": "Renamed Workflow", "paused": True}
    )
    assert updated.name == "Renamed Workflow"
    assert updated.paused is True

    # Starting paused workflow raises ValueError
    with pytest.raises(ValueError, match="paused"):
        await WorkflowService.start_run(db, owner, wf.id)

    # Delete workflow
    deleted = await WorkflowService.delete_workflow(db, owner, wf.id)
    assert deleted is True
    assert await WorkflowService.get_workflow(db, owner, wf.id) is None


@pytest.mark.asyncio
async def test_failed_action_marks_run_failed_and_skips_later_steps(db_session, user_id):
    db = db_session
    workflow = await WorkflowService.create_workflow(db, user_id, {
        "name": "Failure handling",
        "steps": [
            {"id": "first", "type": "action", "name": "First", "prompt": "Do work", "next_step_id": "second"},
            {"id": "second", "type": "action", "name": "Second", "prompt": "Continue"},
        ],
    })

    run = await WorkflowService.start_run(
        db, user_id, workflow.id, rt=FailedTurnRuntime(db, user_id)
    )

    assert run.status == "failed"
    assert "engine failed" in run.error
    assert run.step_states["first"]["status"] == "failed"
    assert run.context["steps"]["first"]["status"] == "failed"
    assert "second" not in run.step_states


@pytest.mark.asyncio
async def test_manual_run_starts_after_trigger_and_uses_supplied_input(db_session, user_id):
    workflow = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Triggered workflow",
        "steps": [
            {
                "id": "trigger",
                "type": "trigger",
                "name": "Manual start",
                "trigger_type": "manual",
                "next_step_id": "analyze",
            },
            {
                "id": "analyze",
                "type": "llm",
                "name": "Analyze input",
                "prompt": "Summarize {{input.message}}",
            },
        ],
    })

    run = await WorkflowService.start_run(
        db_session,
        user_id,
        workflow.id,
        input_data={"message": "the issue reported by the customer"},
    )

    assert run.status == "completed"
    assert run.step_states["trigger"]["status"] == "completed"
    assert run.step_states["trigger"]["output"] == "Workflow started (manual)"
    assert "Trigger fired" not in run.step_states["trigger"]["output"]
    assert "the issue reported by the customer" in run.step_states["analyze"]["output"]


@pytest.mark.asyncio
async def test_run_fails_with_actionable_error_when_template_input_is_missing(db_session, user_id):
    workflow = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Requires an input",
        "steps": [
            {"id": "answer", "type": "llm", "name": "Answer", "prompt": "Summarize {{input.message}}"},
        ],
    })

    run = await WorkflowService.start_run(db_session, user_id, workflow.id, input_data={})

    assert run.status == "failed"
    assert "input.message" in run.error
    assert run.step_states["answer"]["status"] == "failed"


@pytest.mark.asyncio
async def test_single_step_test_resolves_prior_step_outputs(db_session, user_id):
    workflow = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Step test inputs",
        "steps": [
            {"id": "source", "type": "llm", "name": "Source", "prompt": "Generate a summary"},
            {"id": "next", "type": "llm", "name": "Next", "prompt": "Review {{steps.source.output}}"},
        ],
    })

    result = await WorkflowService.run_single_step(
        db_session,
        user_id,
        workflow.id,
        "next",
        input_data={"message": "ignored", "_workflow_steps": {"source": {"output": "prior result"}}},
    )

    assert result["status"] == "completed"
    assert "prior result" in result["output"]
