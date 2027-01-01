import pytest
from app.services.workflow_service import (
    WorkflowService,
    condition_prompt,
    evaluate_condition,
    parse_condition_answer,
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


class _FakeAdapter:
    def __init__(self, key, label, *, models=None, probe_models=None, custom_models=False):
        self.key = key
        self.label = label
        self.models = models or []
        self._probe_models = probe_models
        self.custom_models = custom_models

    def new_session_id(self):
        return "sess-1"

    async def probe(self):
        from app.services.provider_adapter import EngineProbe

        return EngineProbe(
            installed=True,
            ready=True,
            version="1.0",
            signed_in=True,
            models=self._probe_models,
        )


class _ProviderRoutingRuntime:
    """Minimal runtime backed by a real EngineRegistry and agent DB rows."""

    def __init__(self, db, owner_id, adapters):
        from contextlib import asynccontextmanager
        from app.services.engine_registry import EngineRegistry

        self.db = db
        self.owner_id = owner_id
        self.adapters = adapters
        self.engines = EngineRegistry(self)
        self.created_threads = []

        @asynccontextmanager
        async def _session():
            yield self.db

        self.session = _session

    async def prepare_adapter(self, engine_id, adapter):
        return None

    async def create_thread(self, *, provider=None, model=None, effort=None, title=None, agent_id=None, **kwargs):
        from app.db.models.thread import Thread
        from app.services import agent_store
        from app.services.engine_registry import InvalidModel, UnknownEngine
        from app.services.thread_runtime import EngineModelInvalid, UnknownProvider

        if agent_id is not None:
            agent = await agent_store.get_agent(self.db, agent_id)
            if agent is not None:
                provider = provider or agent.provider
        provider = provider or "claude"
        try:
            self.engines.check_model(provider, model)
        except UnknownEngine:
            raise UnknownProvider(provider) from None
        except InvalidModel as exc:
            raise EngineModelInvalid(str(exc)) from None

        self.created_threads.append(
            {"provider": provider, "model": model, "effort": effort, "agent_id": agent_id, "title": title}
        )
        thread = Thread(owner_id=self.owner_id, provider=provider, model=model, title=title, agent_id=agent_id)
        self.db.add(thread)
        await self.db.flush()
        return thread

    async def send_turn(self, thread_id, prompt, **kwargs):
        from app.db.models.turn import Turn

        turn = Turn(thread_id=thread_id, seq=1, prompt_text=prompt, status="succeeded", result="ok")
        self.db.add(turn)
        await self.db.flush()
        return turn


@pytest.mark.asyncio
async def test_explicit_codex_provider_model_is_not_checked_against_gemini_agent(db_session, user_id):
    from app.services import agent_store
    from app.services.provider_adapter import ModelOption

    gemini_agent = await agent_store.create_agent(
        db_session, owner_id=user_id, name="Gemini Agent", provider="gemini", model="gemini-2.5-pro"
    )
    rt = _ProviderRoutingRuntime(
        db_session,
        user_id,
        {
            "gemini": _FakeAdapter(
                "gemini",
                "Gemini CLI",
                models=[ModelOption("gemini-2.5-pro", "Gemini 2.5 Pro")],
                custom_models=False,
            ),
            "codex": _FakeAdapter(
                "codex",
                "Codex",
                models=[],
                probe_models=[ModelOption("gpt-5.4", "GPT-5.4")],
                custom_models=True,
            ),
        },
    )

    wf = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Codex step on Gemini agent",
        "steps": [
            {
                "id": "codex_step",
                "type": "llm",
                "name": "Codex Step",
                "agent_id": gemini_agent.id,
                "provider": "codex",
                "model": "gpt-5.4",
                "effort": "high",
                "prompt": "Summarize {{input.message}}",
            }
        ],
    })
    assert wf.steps[0]["provider"] == "codex"
    assert wf.steps[0]["model"] == "gpt-5.4"

    run = await WorkflowService.start_run(db_session, user_id, wf.id, input_data={"message": "hi"}, rt=rt)
    assert run.status == "completed"
    assert rt.created_threads[-1]["provider"] == "codex"
    assert rt.created_threads[-1]["model"] == "gpt-5.4"
    assert rt.created_threads[-1]["effort"] == "high"

    step_result = await WorkflowService.run_single_step(
        db_session, user_id, wf.id, "codex_step", input_data={"message": "hi"}, rt=rt
    )
    assert step_result["status"] == "succeeded"
    assert rt.created_threads[-1]["provider"] == "codex"
    assert rt.created_threads[-1]["model"] == "gpt-5.4"
    assert rt.created_threads[-1]["effort"] == "high"


@pytest.mark.asyncio
async def test_legacy_model_only_workflow_requires_explicit_provider_even_when_catalogs_change(db_session, user_id):
    from app.services import agent_store
    from app.services.provider_adapter import ModelOption

    gemini_agent = await agent_store.create_agent(
        db_session, owner_id=user_id, name="Gemini Agent", provider="gemini", model="gemini-2.5-pro"
    )
    cursor_agent = await agent_store.create_agent(
        db_session, owner_id=user_id, name="Cursor Agent", provider="cursor", model="auto"
    )
    codex_agent = await agent_store.create_agent(
        db_session, owner_id=user_id, name="Codex Agent", provider="codex", model="gpt-5.4"
    )
    rt = _ProviderRoutingRuntime(
        db_session,
        user_id,
        {
            "gemini": _FakeAdapter(
                "gemini",
                "Gemini CLI",
                models=[ModelOption("gemini-2.5-pro", "Gemini 2.5 Pro")],
                custom_models=False,
            ),
            "codex": _FakeAdapter(
                "codex",
                "Codex",
                models=[],
                # Suppose 'migrated-model' used to exist on codex, then disappeared from codex
                probe_models=[ModelOption("gpt-5.4", "GPT-5.4")],
                custom_models=True,
            ),
            "openrouter": _FakeAdapter(
                "openrouter",
                "OpenRouter",
                models=[],
                # ...and later appeared uniquely under openrouter
                probe_models=[ModelOption("migrated-model", "Migrated Model")],
                custom_models=True,
            ),
            "cursor": _FakeAdapter(
                "cursor",
                "Cursor",
                models=[ModelOption("auto", "Auto")],
                custom_models=False,
            ),
            "opencode": _FakeAdapter(
                "opencode",
                "OpenCode",
                models=[ModelOption("auto", "Auto")],
                custom_models=False,
            ),
        },
    )

    # 1. Changed catalogs regression: 'migrated-model' now appears uniquely under openrouter,
    # and 'gpt-5.4' appears uniquely under codex, but without a saved provider both must fail closed
    # rather than silently rerouting to another provider.
    for model_id, agent_row in (("migrated-model", codex_agent), ("gpt-5.4", gemini_agent)):
        legacy_unique = await WorkflowService.create_workflow(db_session, user_id, {
            "name": f"Legacy {model_id}",
            "steps": [
                {
                    "id": "s1",
                    "type": "llm",
                    "name": "Legacy LLM",
                    "agent_id": agent_row.id,
                    "model": model_id,
                    "prompt": "Hello",
                }
            ],
        })
        run_unique = await WorkflowService.start_run(db_session, user_id, legacy_unique.id, rt=rt)
        assert run_unique.status == "failed"
        assert "no saved provider" in run_unique.error.lower()
        with pytest.raises(ValueError, match="no saved provider"):
            await WorkflowService.run_single_step(db_session, user_id, legacy_unique.id, "s1", rt=rt)
        assert rt.created_threads == []

    # 2. Ambiguous and unknown model-only legacy steps also fail closed (even on matching/custom agents)
    for step_type, agent_row, model_id in (
        ("llm", gemini_agent, "auto"),
        ("agent", cursor_agent, "auto"),
        ("llm", codex_agent, "custom-unlisted-model"),
    ):
        legacy_step = await WorkflowService.create_workflow(db_session, user_id, {
            "name": f"Legacy {step_type} {model_id}",
            "steps": [
                {
                    "id": "s1",
                    "type": step_type,
                    "name": "Step One",
                    "agent_id": agent_row.id,
                    "model": model_id,
                    "prompt": "Hello",
                }
            ],
        })
        run_res = await WorkflowService.start_run(db_session, user_id, legacy_step.id, rt=rt)
        assert run_res.status == "failed"
        assert "no saved provider" in run_res.error.lower()
        with pytest.raises(ValueError, match="no saved provider"):
            await WorkflowService.run_single_step(db_session, user_id, legacy_step.id, "s1", rt=rt)
        assert rt.created_threads == []

    # 3. Explicit provider/model pair routes directly to the chosen provider even for shared/custom IDs
    explicit_shared = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Explicit Shared Model",
        "steps": [
            {
                "id": "s1",
                "type": "agent",
                "name": "OpenCode Step",
                "agent_id": cursor_agent.id,
                "provider": "opencode",
                "model": "auto",
                "prompt": "Hello",
            }
        ],
    })
    run_explicit_shared = await WorkflowService.start_run(db_session, user_id, explicit_shared.id, rt=rt)
    assert run_explicit_shared.status == "completed"
    assert rt.created_threads[-1]["provider"] == "opencode"
    assert rt.created_threads[-1]["model"] == "auto"

    # 4. Step with neither provider nor model falls back to the selected agent's provider safely
    agent_default_wf = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Agent Default Step",
        "steps": [
            {
                "id": "s1",
                "type": "agent",
                "name": "Agent Default",
                "agent_id": cursor_agent.id,
                "prompt": "Hello",
            }
        ],
    })
    run_default = await WorkflowService.start_run(db_session, user_id, agent_default_wf.id, rt=rt)
    assert run_default.status == "completed"
    assert rt.created_threads[-1]["provider"] == "cursor"
    assert rt.created_threads[-1]["model"] is None


class _ConditionJudgeRuntime:
    def __init__(self, db, owner_id, replies):
        self.db = db
        self.owner_id = owner_id
        self.replies = list(replies)
        self.prompts = []
        self.created = []

    async def create_thread(self, **kwargs):
        from app.db.models.thread import Thread

        self.created.append(kwargs)
        thread = Thread(owner_id=self.owner_id, provider=kwargs.get("provider") or "codex")
        self.db.add(thread)
        await self.db.flush()
        return thread

    async def send_turn(self, thread_id, prompt, **kwargs):
        from app.db.models.turn import Turn

        self.prompts.append((prompt, kwargs))
        reply = self.replies.pop(0) if self.replies else "yes"
        turn = Turn(thread_id=thread_id, seq=len(self.prompts), prompt_text=prompt, status="succeeded", result=reply)
        self.db.add(turn)
        await self.db.flush()
        return turn


def test_condition_prompt_and_answer_parser_match_openbot():
    assert "Condition: The input is not empty." in condition_prompt("", "")
    assert "--- input ---\n(empty)" in condition_prompt("", "")
    built = condition_prompt("Customer requests a refund", "Please refund my order")
    assert "Condition: Customer requests a refund" in built
    assert "--- input ---\nPlease refund my order" in built

    assert parse_condition_answer("yes") == "yes"
    assert parse_condition_answer("  Yes.") == "yes"
    assert parse_condition_answer("true") == "yes"
    assert parse_condition_answer("NO!") == "no"
    assert parse_condition_answer("false") == "no"
    assert parse_condition_answer("Maybe later") is None


@pytest.mark.asyncio
async def test_openbot_style_ai_condition_judges_input_and_routes_yes_no_branches(db_session, user_id):
    wf = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "AI Condition Routing",
        "steps": [
            {"id": "trig", "type": "trigger", "name": "Start", "trigger_type": "manual", "next_step_id": "prep"},
            {"id": "prep", "type": "llm", "name": "Summarize", "provider": "codex", "model": "gpt-6-luna", "prompt": "Summarize {{input.message}}", "next_step_id": "cond"},
            {
                "id": "cond",
                "type": "condition",
                "name": "Needs refund?",
                "rule": "The summary mentions a refund request",
                "provider": "codex",
                "model": "gpt-6-luna",
                "effort": "low",
                "if_true": "yes_end",
                "if_false": "no_end",
            },
            {"id": "yes_end", "type": "end", "name": "Yes end", "status": "completed", "message": "YES: {{steps.cond.output}}"},
            {"id": "no_end", "type": "end", "name": "No end", "status": "completed", "message": "NO: {{steps.cond.output}}"},
        ],
    })

    # 1. Model answers Yes -> routes to if_true and forwards input text
    rt_yes = _ConditionJudgeRuntime(db_session, user_id, ["Summary: refund requested", "Yes."])
    run_yes = await WorkflowService.start_run(db_session, user_id, wf.id, input_data={"message": "refund pls"}, rt=rt_yes)
    assert run_yes.status == "completed"
    assert run_yes.step_states["cond"]["branch"] == "yes"
    assert run_yes.step_states["cond"]["result"] is True
    assert run_yes.step_states["yes_end"]["message"] == "YES: Summary: refund requested"
    assert "no_end" not in run_yes.step_states
    assert "Condition: The summary mentions a refund request" in rt_yes.prompts[1][0]
    assert "Summary: refund requested" in rt_yes.prompts[1][0]
    assert rt_yes.prompts[1][1]["approval_mode"] == "plan"

    # 2. Model answers No -> routes to if_false
    rt_no = _ConditionJudgeRuntime(db_session, user_id, ["Summary: general hello", "no"])
    run_no = await WorkflowService.start_run(db_session, user_id, wf.id, input_data={"message": "hi"}, rt=rt_no)
    assert run_no.status == "completed"
    assert run_no.step_states["cond"]["branch"] == "no"
    assert run_no.step_states["cond"]["result"] is False
    assert run_no.step_states["no_end"]["message"] == "NO: Summary: general hello"
    assert "yes_end" not in run_no.step_states

    # 3. Unclear answer -> fails closed with actionable error
    rt_unclear = _ConditionJudgeRuntime(db_session, user_id, ["Summary: ambiguous", "Maybe"])
    run_unclear = await WorkflowService.start_run(db_session, user_id, wf.id, input_data={"message": "?"}, rt=rt_unclear)
    assert run_unclear.status == "failed"
    assert "Yes or No" in (run_unclear.error or "")

    # 4. Single-step run on AI Condition works and returns branch
    rt_single = _ConditionJudgeRuntime(db_session, user_id, ["yes"])
    single = await WorkflowService.run_single_step(
        db_session,
        user_id,
        wf.id,
        "cond",
        input_data={"_workflow_steps": {"prep": {"output": "Customer wants a refund"}}},
        rt=rt_single,
    )
    assert single["status"] == "completed"
    assert single["branch"] == "yes"
    assert single["result"] is True
    assert single["output"] == "Customer wants a refund"


@pytest.mark.asyncio
async def test_multi_edge_fan_out_and_fan_in_execution(db_session, user_id):
    # Fan-out: LLM -> [cond1, cond2] -> [yes_1, no_2]
    wf_fan_out = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Fan-Out Conditions",
        "steps": [
            {"id": "trig", "type": "trigger", "name": "Start", "trigger_type": "manual", "next_step_id": "prep"},
            {
                "id": "prep",
                "type": "llm",
                "name": "Summarize",
                "provider": "codex",
                "model": "gpt-6-luna",
                "prompt": "Summarize {{input.message}}",
                "next_step_id": "cond1",
                "edges": [
                    {"port": "out", "target_step_id": "cond1", "target_port": "text"},
                    {"port": "out", "target_step_id": "cond2", "target_port": "text"},
                ],
            },
            {
                "id": "cond1",
                "type": "condition",
                "name": "Is urgent?",
                "rule": "Mentions outage or urgent",
                "provider": "codex",
                "model": "gpt-6-luna",
                "if_true": "yes_1",
                "if_false": "no_1",
            },
            {
                "id": "cond2",
                "type": "condition",
                "name": "Wants refund?",
                "rule": "Requests a refund",
                "provider": "codex",
                "model": "gpt-6-luna",
                "if_true": "yes_2",
                "if_false": "no_2",
            },
            {"id": "yes_1", "type": "end", "name": "Urgent end", "status": "completed", "message": "URGENT: {{steps.cond1.output}}"},
            {"id": "no_1", "type": "end", "name": "Non-urgent end", "status": "completed", "message": "NORMAL"},
            {"id": "yes_2", "type": "end", "name": "Refund end", "status": "completed", "message": "REFUND"},
            {"id": "no_2", "type": "end", "name": "Keep end", "status": "completed", "message": "NO_REFUND: {{steps.cond2.output}}"},
        ],
    })

    rt_out = _ConditionJudgeRuntime(db_session, user_id, ["Summary: site outage reported", "yes", "no"])
    run_out = await WorkflowService.start_run(db_session, user_id, wf_fan_out.id, input_data={"message": "outage"}, rt=rt_out)
    assert run_out.status == "completed"
    assert run_out.step_states["cond1"]["branch"] == "yes"
    assert run_out.step_states["cond2"]["branch"] == "no"
    assert run_out.step_states["yes_1"]["message"] == "URGENT: Summary: site outage reported"
    assert run_out.step_states["no_2"]["message"] == "NO_REFUND: Summary: site outage reported"
    assert "no_1" not in run_out.step_states
    assert "yes_2" not in run_out.step_states
    assert "Summary: site outage reported" in rt_out.prompts[1][0]
    assert "Summary: site outage reported" in rt_out.prompts[2][0]

    # Fan-in: [prep_a, prep_b] -> cond -> yes_end merges both upstream outputs
    wf_fan_in = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Fan-In Condition",
        "steps": [
            {
                "id": "trig",
                "type": "trigger",
                "name": "Start",
                "trigger_type": "manual",
                "next_step_id": "prep_a",
                "edges": [
                    {"port": "out", "target_step_id": "prep_a", "target_port": "text"},
                    {"port": "out", "target_step_id": "prep_b", "target_port": "text"},
                ],
            },
            {"id": "prep_a", "type": "llm", "name": "Branch A", "provider": "codex", "model": "gpt-6-luna", "prompt": "A", "next_step_id": "cond"},
            {"id": "prep_b", "type": "llm", "name": "Branch B", "provider": "codex", "model": "gpt-6-luna", "prompt": "B", "next_step_id": "cond"},
            {
                "id": "cond",
                "type": "condition",
                "name": "Combined Check",
                "rule": "Both branches agree",
                "provider": "codex",
                "model": "gpt-6-luna",
                "if_true": "yes_end",
            },
            {"id": "yes_end", "type": "end", "name": "Done", "status": "completed", "message": "{{steps.cond.output}}"},
        ],
    })
    rt_in = _ConditionJudgeRuntime(db_session, user_id, ["Alpha output", "Beta output", "yes"])
    run_in = await WorkflowService.start_run(db_session, user_id, wf_fan_in.id, input_data={}, rt=rt_in)
    assert run_in.status == "completed"
    assert run_in.step_states["yes_end"]["message"] == "Alpha output\n\nBeta output"

    # Approval fan-out: approval -> approve -> [done_a, done_b]
    wf_app = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Approval Fan-Out",
        "steps": [
            {
                "id": "gate",
                "type": "approval",
                "name": "Gate",
                "prompt": "Approve?",
                "on_approve": "done_a",
                "edges": [
                    {"port": "approve", "target_step_id": "done_a", "target_port": "text"},
                    {"port": "approve", "target_step_id": "done_b", "target_port": "text"},
                ],
            },
            {"id": "done_a", "type": "end", "name": "End A", "status": "completed", "message": "A ok"},
            {"id": "done_b", "type": "end", "name": "End B", "status": "completed", "message": "B ok"},
        ],
    })
    run_app = await WorkflowService.start_run(db_session, user_id, wf_app.id, input_data={})
    assert run_app.status == "waiting_approval"
    resolved = await WorkflowService.resolve_approval(db_session, user_id, run_app.id, "approve", notes="Go")
    assert resolved.status == "completed"
    assert resolved.step_states["done_a"]["message"] == "A ok"
    assert resolved.step_states["done_b"]["message"] == "B ok"

    # End deferral: fast branch to End waits for slower sibling branch before running End once
    wf_defer_end = await WorkflowService.create_workflow(db_session, user_id, {
        "name": "Defer End Behind Pending Branches",
        "steps": [
            {
                "id": "trig",
                "type": "trigger",
                "name": "Start",
                "trigger_type": "manual",
                "next_step_id": "fast_cond",
                "edges": [
                    {"port": "out", "target_step_id": "fast_cond", "target_port": "text"},
                    {"port": "out", "target_step_id": "slow_agent", "target_port": "text"},
                ],
            },
            {
                "id": "fast_cond",
                "type": "condition",
                "name": "Fast rule",
                "target": "input.message",
                "operator": "contains",
                "value": "skip",
                "if_false": "end_final",
            },
            {
                "id": "slow_agent",
                "type": "agent",
                "name": "Slow Agent",
                "provider": "codex",
                "model": "gpt-6-luna",
                "prompt": "Answer {{input.message}}",
                "next_step_id": "end_final",
            },
            {
                "id": "end_final",
                "type": "end",
                "name": "End Final",
                "status": "completed",
                "message": "Agent said: {{steps.slow_agent.output}}",
            },
        ],
    })
    rt_defer = _ConditionJudgeRuntime(db_session, user_id, ["Marvel answer ready"])
    run_defer = await WorkflowService.start_run(
        db_session,
        user_id,
        wf_defer_end.id,
        input_data={"message": "Spider-Man"},
        rt=rt_defer,
    )
    assert run_defer.status == "completed"
    assert run_defer.step_states["end_final"]["message"] == "Agent said: Marvel answer ready"
