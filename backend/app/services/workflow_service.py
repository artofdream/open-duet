"""Multi-step workflow service with condition evaluation, branching, and approval checkpoints."""
import asyncio
import copy
import hashlib
import hmac
import json
import logging
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import delete, desc, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from app.db import tenant_schema
from app.db.transactions import begin_write, release_snapshot
from app.db.models.turn import Turn
from app.db.models.workflow import Workflow, WorkflowRun
from app.schemas.workflow import _clean_optional_str, step_outgoing_edges, validate_workflow_graph

logger = logging.getLogger(__name__)


def _steps_without_legacy_webhook_secrets(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {key: value for key, value in step.items() if key != "webhook_secret"}
        for step in steps
    ]


def _resolve_step_thread_args(step: dict[str, Any]) -> tuple[int | None, str | None, str | None, str | None]:
    """Resolve `(agent_id, provider, model, effort)` for an LLM/agent/action/condition step.

    Explicit `(provider, model)` pairs are passed directly to `create_thread`.
    Model-only legacy steps without a saved provider fail closed so changed or
    custom-capable catalogs never silently reroute to a different provider.
    """
    step_type = step.get("type", "action")
    provider = _clean_optional_str(step.get("provider"))
    model = _clean_optional_str(step.get("model"))
    effort = _clean_optional_str(step.get("effort"))
    raw_agent_id = step.get("agent_id")
    if raw_agent_id is not None:
        agent_id: int | None = raw_agent_id
    elif provider is not None and step_type in ("llm", "condition"):
        agent_id = None
    else:
        agent_id = 1

    if provider is None and model is not None:
        raise ValueError(
            f"Model '{model}' has no saved provider and cannot be inferred safely from current catalogs. "
            "Edit this step to select a provider and model, then save the workflow."
        )

    return agent_id, provider, model, effort


async def _create_step_thread(
    rt: Any, step: dict[str, Any], *, title: str
):
    agent_id, provider, model, effort = _resolve_step_thread_args(step)
    try:
        return await rt.create_thread(
            agent_id=agent_id,
            provider=provider,
            model=model,
            effort=effort,
            title=title,
        )
    except Exception as exc:
        # When an Auto-mode Condition step has no default agent #1, pick the first ready engine or open agent.
        if (
            step.get("type") == "condition"
            and step.get("agent_id") is None
            and provider is None
            and model is None
            and exc.__class__.__name__ in ("UnknownAgent", "AgentArchived")
        ):
            adapters = getattr(rt, "adapters", None) or {}
            fallback_provider = next(iter(adapters.keys()), None)
            if fallback_provider is not None:
                return await rt.create_thread(
                    agent_id=None,
                    provider=fallback_provider,
                    model=None,
                    effort=effort,
                    title=title,
                )
        raise


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def render_template(template: str, context: dict[str, Any]) -> str:
    """Interpolate variables formatted as {{input.field}} or {{steps.<step_id>.output}}."""
    pattern = re.compile(r"\{\{\s*([\w\.\-]+)\s*\}\}")

    def replace_var(match: re.Match) -> str:
        var_path = match.group(1).split(".")
        curr: Any = context
        for part in var_path:
            if isinstance(curr, dict) and part in curr:
                curr = curr[part]
            else:
                return match.group(0)  # leave unreplaced if not found
        if curr is None:
            return ""
        if isinstance(curr, (dict, list, bool)):
            return json.dumps(curr, ensure_ascii=False, separators=(",", ":"))
        return str(curr)

    return pattern.sub(replace_var, template)


def missing_template_values(template: str, context: dict[str, Any]) -> list[str]:
    """Return unresolved workflow references instead of silently prompting with placeholders."""
    missing = []
    for match in re.finditer(r"{{\s*([\w.\-]+)\s*}}", template):
        path = match.group(1)
        value = resolve_context_target(context, path)
        if value is None:
            missing.append(path)
    return missing


def resolve_context_target(context: dict[str, Any], target_path: str) -> Any:
    """Retrieve nested context value by dot notation (e.g. 'steps.triage.output')."""
    parts = target_path.strip().split(".")
    curr: Any = context
    for p in parts:
        if isinstance(curr, dict) and p in curr:
            curr = curr[p]
        else:
            return None
    return curr


def has_context_target(context: dict[str, Any], target_path: str) -> bool:
    """Distinguish a missing path from a path whose value is explicitly null."""
    parts = target_path.strip().split(".")
    curr: Any = context
    for part in parts:
        if not isinstance(curr, dict) or part not in curr:
            return False
        curr = curr[part]
    return True


def condition_prompt(rule: str, input_text: str) -> str:
    """Build the openbot-style binary Yes/No prompt for an AI Condition step."""
    rule_text = (rule or "").strip() or "The input is not empty."
    body = input_text if input_text else "(empty)"
    return "\n\n".join([
        "You judge one condition of a workflow. Read the input, then answer with one English word: yes or no. Answer in English also when the condition or the input uses another language.",
        f"Condition: {rule_text}",
        f"--- input ---\n{body}",
    ])


def parse_condition_answer(text: str) -> str | None:
    """Parse leading 'yes'/'no'/'true'/'false' decision word from a model reply."""
    match = re.match(r"^[^a-zA-Z]*([a-zA-Z]+)", (text or "").strip())
    if not match:
        return None
    word = match.group(1).lower()
    if word in ("yes", "true"):
        return "yes"
    if word in ("no", "false"):
        return "no"
    return None


def _is_legacy_condition(step: dict[str, Any]) -> bool:
    return bool(_clean_optional_str(step.get("target"))) and _clean_optional_str(step.get("rule")) is None


def _condition_input_text(
    context: dict[str, Any],
    step_states: dict[str, Any],
    workflow_steps: list[dict[str, Any]],
    step_id: str,
) -> str:
    """Collect the upstream text input passed into a Condition step."""
    upstream_outputs: list[str] = []
    steps_ctx = context.get("steps") if isinstance(context.get("steps"), dict) else {}
    for candidate in workflow_steps:
        cid = candidate.get("id")
        if not cid or cid == step_id:
            continue
        if candidate.get("type") in ("trigger", "note", "shape", "section", "text"):
            continue
        points_here = any(
            edge["target_step_id"] == step_id
            for edge in step_outgoing_edges(candidate)
        )
        if not points_here:
            continue
        ctx_entry = steps_ctx.get(cid)
        state_entry = step_states.get(cid)
        out = None
        if isinstance(ctx_entry, dict) and isinstance(ctx_entry.get("output"), str) and ctx_entry["output"].strip():
            out = ctx_entry["output"]
        elif isinstance(state_entry, dict) and isinstance(state_entry.get("output"), str) and state_entry["output"].strip():
            out = state_entry["output"]
        if out is not None:
            upstream_outputs.append(out)
    if upstream_outputs:
        return "\n\n".join(upstream_outputs)

    # Single-step tests pass prior outputs directly inside context["steps"].
    for entry in steps_ctx.values():
        if isinstance(entry, dict) and isinstance(entry.get("output"), str) and entry["output"].strip():
            upstream_outputs.append(entry["output"])
    if upstream_outputs:
        return "\n\n".join(upstream_outputs)

    raw_input = context.get("input")
    if isinstance(raw_input, dict):
        msg = raw_input.get("message")
        if isinstance(msg, str) and msg.strip():
            return msg
        if len(raw_input) == 1:
            only_val = next(iter(raw_input.values()))
            return str(only_val) if only_val is not None else ""
        if raw_input:
            return "\n".join(f"{k}: {v}" for k, v in raw_input.items() if v is not None)
    return ""


async def _run_turn_to_completion(
    db: AsyncSession,
    rt: Any,
    step: dict[str, Any],
    *,
    prompt: str,
    title: str,
    approval_mode: str,
    run: WorkflowRun | None = None,
    context: dict[str, Any] | None = None,
) -> tuple[str | None, str | None, int | None, int | None]:
    """Execute one assistant turn and wait until completion, returning `(output, error, thread_id, turn_id)`."""
    thread = await _create_step_thread(rt, step, title=title)
    if run is not None and context is not None:
        context["active_thread_id"] = thread.id
        run.context = copy.deepcopy(context)
        flag_modified(run, "context")
        await _commit_with_retry(db)
    turn = await rt.send_turn(
        thread.id,
        prompt,
        approval_mode=approval_mode,
        team_origin="workflow",
    )
    if run is not None and context is not None:
        context["active_thread_id"] = thread.id
        context["active_turn_id"] = turn.id
        run.context = copy.deepcopy(context)
        flag_modified(run, "context")
        await _commit_with_retry(db)
    max_wait = 180
    waited = 0.0
    poll_interval = 0.5
    while waited < max_wait:
        await asyncio.sleep(poll_interval)
        waited += poll_interval
        await release_snapshot(db)
        turn_row = await db.scalar(
            select(Turn)
            .where(Turn.id == turn.id)
            .execution_options(populate_existing=True)
        )
        if turn_row and turn_row.status != "running":
            if turn_row.status == "succeeded":
                return turn_row.result or "Completed.", None, thread.id, turn.id
            err = (
                turn_row.error
                or turn_row.result
                or f"Assistant turn ended with status '{turn_row.status}'."
            )
            return None, err, thread.id, turn.id
    return None, f"Turn {turn.id} timed out waiting for assistant reply.", thread.id, turn.id


def _pending_has_ancestor(
    candidate_id: str,
    other_pending: list[str],
    steps_by_id: dict[str, dict[str, Any]],
) -> bool:
    """Return True if any other currently queued step can reach `candidate_id`."""
    for start_id in other_pending:
        if start_id == candidate_id:
            continue
        seen = {start_id}
        stack = [start_id]
        while stack:
            curr_id = stack.pop()
            step = steps_by_id.get(curr_id)
            if not step:
                continue
            for edge in step_outgoing_edges(step):
                nxt = edge["target_step_id"]
                if nxt == candidate_id:
                    return True
                if nxt not in seen and nxt in steps_by_id:
                    seen.add(nxt)
                    stack.append(nxt)
    return False


def _pop_ready_pending_step(
    pending: list[str],
    context: dict[str, Any],
    steps_by_id: dict[str, dict[str, Any]] | None = None,
) -> str | None:
    """Pop the next ready step, deferring `end` and downstream join nodes behind active upstream branches."""
    if not pending:
        return None
    resolved = steps_by_id or {
        s["id"]: s
        for s in (context.get("_workflow_snapshot") or [])
        if isinstance(s, dict) and s.get("id")
    }
    if not resolved:
        return pending.pop(0)

    non_end_indices = [
        idx for idx, sid in enumerate(pending)
        if (resolved.get(sid) or {}).get("type") != "end"
    ]
    for idx in non_end_indices:
        sid = pending[idx]
        if not _pending_has_ancestor(sid, pending, resolved):
            return pending.pop(idx)
    if non_end_indices:
        return pending.pop(non_end_indices[0])

    for idx, sid in enumerate(pending):
        if not _pending_has_ancestor(sid, pending, resolved):
            return pending.pop(idx)
    return pending.pop(0)


def _advance_next_step(
    run: WorkflowRun,
    context: dict[str, Any],
    step: dict[str, Any],
    port: str,
    steps_by_id: dict[str, dict[str, Any]] | None = None,
) -> list[str]:
    """Queue outgoing fan-out targets for `port` and advance `run.current_step_id` cleanly."""
    targets = list(
        dict.fromkeys(
            edge["target_step_id"]
            for edge in step_outgoing_edges(step)
            if edge["port"] == port
        )
    )
    pending = [sid for sid in (context.get("_pending_steps") or []) if isinstance(sid, str)]
    for target_id in targets:
        if target_id not in pending:
            pending.append(target_id)
    run.current_step_id = _pop_ready_pending_step(pending, context, steps_by_id)
    if pending:
        context["_pending_steps"] = pending
    else:
        context.pop("_pending_steps", None)
    if not run.current_step_id:
        run.status = "completed"
        run.finished_at = utcnow()
    return targets


def _pop_pending_step(
    run: WorkflowRun,
    context: dict[str, Any],
    steps_by_id: dict[str, dict[str, Any]] | None = None,
) -> str | None:
    pending = [sid for sid in (context.get("_pending_steps") or []) if isinstance(sid, str)]
    next_id = _pop_ready_pending_step(pending, context, steps_by_id)
    if pending:
        context["_pending_steps"] = pending
    else:
        context.pop("_pending_steps", None)
    run.current_step_id = next_id
    return next_id


def evaluate_condition(target_value: Any, operator: str, expected_value: str) -> bool:
    """Evaluate condition operators against resolved context values."""
    s_val = str(target_value) if target_value is not None else ""
    exp = expected_value or ""

    if operator == "contains":
        return exp.lower() in s_val.lower()
    elif operator == "not_contains":
        return exp.lower() not in s_val.lower()
    elif operator == "equals":
        return s_val.strip().lower() == exp.strip().lower()
    elif operator == "not_equals":
        return s_val.strip().lower() != exp.strip().lower()
    elif operator == "matches_regex":
        try:
            return bool(re.search(exp, s_val, re.IGNORECASE))
        except re.error:
            return False
    elif operator == "is_empty":
        return not s_val.strip()
    elif operator == "is_not_empty":
        return bool(s_val.strip())
    return False



async def _commit_with_retry(db: AsyncSession, max_retries: int = 5) -> None:
    for attempt in range(max_retries):
        try:
            await db.commit()
            return
        except Exception as e:
            if "locked" in str(e).lower() and attempt < max_retries - 1:
                await db.rollback()
                await asyncio.sleep(0.1 * (attempt + 1))
                continue
            raise


class WorkflowService:
    _active_run_tasks: dict[tuple[str | None, str, int], asyncio.Task] = {}

    @staticmethod
    def run_task_key(owner_id: str, run_id: int) -> tuple[str | None, str, int]:
        return tenant_schema.current_schema(), owner_id, run_id

    @staticmethod
    async def list_workflows(db: AsyncSession, owner_id: str) -> list[Workflow]:
        result = await db.scalars(
            select(Workflow).where(Workflow.owner_id == owner_id).order_by(desc(Workflow.updated_at))
        )
        return list(result.all())

    @staticmethod
    async def get_workflow(db: AsyncSession, owner_id: str, workflow_id: int) -> Workflow | None:
        return await db.scalar(
            select(Workflow).where(Workflow.id == workflow_id, Workflow.owner_id == owner_id)
        )

    @staticmethod
    async def create_workflow(db: AsyncSession, owner_id: str, data: dict[str, Any]) -> Workflow:
        steps = _steps_without_legacy_webhook_secrets(data.get("steps") or [])
        validate_workflow_graph(steps)
        trigger = next((step for step in steps if step.get("type") == "trigger"), None)
        trigger_spec = {
            key: value for key, value in (data.get("trigger_spec") or {}).items()
            if key not in {"webhook_secret_hashes", "webhook_secret", "schedule_state"}
        }
        workflow = Workflow(
            owner_id=owner_id,
            name=data["name"].strip(),
            description=data.get("description"),
            trigger_type=(trigger or {}).get("trigger_type", data.get("trigger_type", "manual")),
            trigger_spec=trigger_spec,
            steps=steps,
            paused=bool(data.get("paused", False)),
        )
        db.add(workflow)
        await db.commit()
        await db.refresh(workflow)
        return workflow

    @staticmethod
    async def update_workflow(
        db: AsyncSession, owner_id: str, workflow_id: int, data: dict[str, Any]
    ) -> Workflow | None:
        await begin_write(db)
        workflow = await db.scalar(
            select(Workflow)
            .where(Workflow.id == workflow_id, Workflow.owner_id == owner_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if workflow is None:
            return None

        if "name" in data and data["name"] is not None:
            workflow.name = data["name"].strip()
        if "description" in data:
            workflow.description = data["description"]
        if "trigger_type" in data and data["trigger_type"] is not None:
            workflow.trigger_type = data["trigger_type"]
        if "trigger_spec" in data and data["trigger_spec"] is not None:
            # Runtime-owned state must not be overwritten by a stale canvas save.
            internal = {
                key: value for key, value in (workflow.trigger_spec or {}).items()
                if key in {"webhook_secret_hashes", "schedule_state"}
            }
            requested = {
                key: value for key, value in data["trigger_spec"].items()
                if key not in {"webhook_secret_hashes", "webhook_secret", "schedule_state"}
            }
            workflow.trigger_spec = {**requested, **internal}
            flag_modified(workflow, "trigger_spec")
        if "steps" in data and data["steps"] is not None:
            validate_workflow_graph(data["steps"])
            workflow.steps = _steps_without_legacy_webhook_secrets(data["steps"])
            trigger = next((step for step in workflow.steps if step.get("type") == "trigger"), None)
            workflow.trigger_type = (trigger or {}).get("trigger_type", "manual")
            flag_modified(workflow, "steps")
            spec = copy.deepcopy(workflow.trigger_spec or {})
            webhook_ids = {
                step["id"] for step in workflow.steps
                if step.get("type") == "trigger" and step.get("trigger_type") == "webhook"
            }
            schedule_ids = {
                step["id"] for step in workflow.steps
                if step.get("type") == "trigger" and step.get("trigger_type") == "schedule"
            }
            hashes = spec.get("webhook_secret_hashes") or {}
            schedule_state = spec.get("schedule_state") or {}
            spec["webhook_secret_hashes"] = {key: value for key, value in hashes.items() if key in webhook_ids}
            spec["schedule_state"] = {key: value for key, value in schedule_state.items() if key in schedule_ids}
            workflow.trigger_spec = spec
            flag_modified(workflow, "trigger_spec")
        if "paused" in data and data["paused"] is not None:
            new_paused = bool(data["paused"])
            if workflow.paused != new_paused:
                workflow.paused = new_paused
                spec = copy.deepcopy(workflow.trigger_spec or {})
                spec.pop("schedule_state", None)
                workflow.trigger_spec = spec
                flag_modified(workflow, "trigger_spec")

        workflow.updated_at = utcnow()
        await _commit_with_retry(db)
        await db.refresh(workflow)
        return workflow

    @staticmethod
    async def delete_workflow(db: AsyncSession, owner_id: str, workflow_id: int, rt: Any = None) -> bool:
        await begin_write(db)
        workflow = await db.scalar(
            select(Workflow)
            .where(Workflow.id == workflow_id, Workflow.owner_id == owner_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if workflow is None:
            return False
        # Close the start gate before cancelling existing work so a concurrent manual or
        # webhook start cannot slip into the delete window.
        workflow.paused = True
        await _commit_with_retry(db)
        await db.refresh(workflow)
        active_ids = list((await db.scalars(
            select(WorkflowRun.id).where(
                WorkflowRun.workflow_id == workflow_id,
                WorkflowRun.owner_id == owner_id,
                WorkflowRun.status.in_(("running", "waiting_approval")),
            )
        )).all())
        for run_id in active_ids:
            await WorkflowService.cancel_run(db, owner_id, run_id, rt=rt)
        await db.delete(workflow)
        await db.commit()
        return True

    @staticmethod
    async def list_runs(
        db: AsyncSession, owner_id: str, workflow_id: int | None = None, limit: int = 50
    ) -> list[WorkflowRun]:
        query = select(WorkflowRun).where(WorkflowRun.owner_id == owner_id)
        if workflow_id is not None:
            query = query.where(WorkflowRun.workflow_id == workflow_id)
        query = query.order_by(desc(WorkflowRun.created_at)).limit(limit)
        result = await db.scalars(query)
        return list(result.all())

    @staticmethod
    async def get_run(db: AsyncSession, owner_id: str, run_id: int) -> WorkflowRun | None:
        return await db.scalar(
            select(WorkflowRun).where(WorkflowRun.id == run_id, WorkflowRun.owner_id == owner_id)
        )

    @staticmethod
    async def verify_webhook_secret(db: AsyncSession, workflow_id: int, secret: str | None) -> bool:
        workflow = await db.get(Workflow, workflow_id)
        if workflow is None:
            return False
        triggers = [
            step for step in (workflow.steps or [])
            if step.get("type") == "trigger" and step.get("trigger_type") == "webhook"
        ]
        hashes = (workflow.trigger_spec or {}).get("webhook_secret_hashes") or {}
        stored_hash = next((hashes.get(step.get("id")) for step in triggers), None)
        actual_hash = hashlib.sha256((secret or "").encode("utf-8")).hexdigest()
        return bool(stored_hash and hmac.compare_digest(str(stored_hash), actual_hash))

    @staticmethod
    async def start_run(
        db: AsyncSession,
        owner_id: str,
        workflow_id: int,
        input_data: dict[str, Any] | None = None,
        trigger: str = "manual",
        rt: Any = None,
        background: bool = False,
        delivery_id_hash: str | None = None,
        delivery_payload_hash: str | None = None,
    ) -> WorkflowRun:
        await begin_write(db)
        workflow = await db.scalar(
            select(Workflow)
            .where(Workflow.id == workflow_id, Workflow.owner_id == owner_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if workflow is None:
            raise ValueError("Workflow not found")
        if workflow.paused:
            raise ValueError("Workflow is paused")

        steps = workflow.steps or []
        steps_by_id = {s["id"]: s for s in steps if isinstance(s, dict) and s.get("id")}
        trigger_step = next((step for step in steps if step.get("type") == "trigger"), None)
        if trigger_step is not None:
            trigger_targets = list(
                dict.fromkeys(
                    edge["target_step_id"]
                    for edge in step_outgoing_edges(trigger_step)
                    if edge["port"] == "out"
                )
            )
            pending_initial_steps = list(trigger_targets)
            first_step_id = _pop_ready_pending_step(pending_initial_steps, {}, steps_by_id)
        else:
            first_step_id = steps[0]["id"] if steps else None
            pending_initial_steps = []
        initial_step_states = {}
        if trigger_step is not None:
            trigger_output = f"Workflow started ({trigger})"
            initial_step_states[trigger_step["id"]] = {
                "id": trigger_step["id"],
                "name": trigger_step.get("name", "Trigger"),
                "type": "trigger",
                "status": "completed",
                "output": trigger_output,
                "started_at": utcnow().isoformat(),
                "finished_at": utcnow().isoformat(),
            }
        else:
            trigger_output = None
        initial_context = {
            "input": copy.deepcopy(input_data or {}),
            "steps": {},
            "_workflow_snapshot": copy.deepcopy(steps),
        }
        if pending_initial_steps:
            initial_context["_pending_steps"] = pending_initial_steps
        if delivery_id_hash is not None:
            initial_context["_webhook_delivery"] = {
                "id_hash": delivery_id_hash,
                "payload_hash": delivery_payload_hash,
            }
        if trigger_step is not None:
            initial_context["steps"][trigger_step["id"]] = {
                "output": trigger_output,
                "status": "completed",
            }

        run = WorkflowRun(
            workflow_id=workflow.id,
            owner_id=owner_id,
            trigger=trigger,
            status="running" if first_step_id else "completed",
            current_step_id=first_step_id,
            context=initial_context,
            step_states=initial_step_states,
            pending_approval=None,
            error=None,
            started_at=utcnow(),
            finished_at=utcnow() if not first_step_id else None,
        )
        db.add(run)
        await _commit_with_retry(db)
        await db.refresh(run)

        if first_step_id:
            if background and rt is not None:
                async def _run_bg():
                    try:
                        async with rt.session() as bg_db:
                            await WorkflowService.step_run(bg_db, run.id, rt=rt)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        logger.exception("workflow background run failed", extra={"run_id": run.id})
                        try:
                            async with rt.session() as failed_db:
                                failed = await failed_db.get(WorkflowRun, run.id)
                                if failed is not None and failed.status == "running":
                                    error = f"Workflow execution failed: {exc}"
                                    states = copy.deepcopy(failed.step_states or {})
                                    if failed.current_step_id and failed.current_step_id in states:
                                        states[failed.current_step_id].update({
                                            "status": "failed",
                                            "error": error,
                                            "finished_at": utcnow().isoformat(),
                                        })
                                    failed.step_states = states
                                    failed.status = "failed"
                                    failed.error = error
                                    failed.current_step_id = None
                                    failed.finished_at = utcnow()
                                    failed.updated_at = utcnow()
                                    await _commit_with_retry(failed_db)
                        except Exception:  # noqa: BLE001
                            logger.exception("could not persist workflow background failure", extra={"run_id": run.id})

                task = asyncio.create_task(_run_bg())
                task_key = WorkflowService.run_task_key(owner_id, run.id)
                WorkflowService._active_run_tasks[task_key] = task
                task.add_done_callback(
                    lambda finished, key=task_key: WorkflowService._active_run_tasks.pop(key, None)
                    if WorkflowService._active_run_tasks.get(key) is finished
                    else None
                )
            else:
                run = await WorkflowService.step_run(db, run.id, rt=rt)

        return run

    @staticmethod
    async def step_run(db: AsyncSession, run_id: int, rt: Any = None) -> WorkflowRun | None:
        """Executes steps sequentially or across branches until paused, ended, or failed."""
        run = await db.get(WorkflowRun, run_id)
        if run is None or run.status != "running":
            return run

        workflow = await db.get(Workflow, run.workflow_id)
        if workflow is None:
            run.status = "failed"
            run.error = "Associated workflow was deleted"
            run.finished_at = utcnow()
            await db.commit()
            return run

        context = dict(run.context or {})
        workflow_steps = context.get("_workflow_snapshot") or workflow.steps or []
        steps_by_id = {s["id"]: s for s in workflow_steps}
        step_states = dict(run.step_states or {})

        # The API permits graphs with up to 300 steps. Give a valid linear graph
        # enough room to run once, while keeping cycles bounded for safety.
        max_iterations = max(100, len(steps_by_id))
        iteration = 0

        while run.status == "running" and run.current_step_id and iteration < max_iterations:
            iteration += 1
            step = steps_by_id.get(run.current_step_id)
            if not step:
                run.status = "failed"
                run.error = f"Step '{run.current_step_id}' not found in workflow definition"
                run.finished_at = utcnow()
                break

            step_id = step["id"]
            step_type = step.get("type", "action")
            step_name = step.get("name", step_id)

            step_states[step_id] = {
                "id": step_id,
                "name": step_name,
                "type": step_type,
                "started_at": utcnow().isoformat(),
                "status": "running",
            }

            if step_type in ("action", "llm", "agent"):
                prompt_template = step.get("prompt", "")
                prompt = render_template(prompt_template, context)
                output_text = ""
                missing_values = missing_template_values(prompt_template, context)
                system_prompt_template = step.get("system_prompt") or ""
                missing_values.extend(missing_template_values(system_prompt_template, context))
                action_error: str | None = (
                    "Missing workflow values: " + ", ".join(sorted(set(missing_values)))
                    if missing_values else None
                )
                if action_error is None and rt is not None:
                    run.context = context
                    run.step_states = step_states
                    run.updated_at = utcnow()
                    flag_modified(run, "step_states")
                    flag_modified(run, "context")
                    await _commit_with_retry(db)
                    try:
                        system_prompt = render_template(system_prompt_template, context)
                        if system_prompt:
                            prompt = f"System prompt:\n{system_prompt}\n\nTask:\n{prompt}"
                        output_text_raw, action_error, _, _ = await _run_turn_to_completion(
                            db,
                            rt,
                            step,
                            prompt=prompt,
                            title=f"Workflow: {step_name}",
                            approval_mode=step.get("approval_mode", "ask"),
                            run=run,
                            context=context,
                        )
                        if output_text_raw is not None:
                            output_text = "Step completed." if output_text_raw == "Completed." else output_text_raw
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:
                        action_error = f"Assistant action failed: {e}"
                elif action_error is None:
                    output_text = f"Simulated output for {step_type} '{step_name}': {prompt[:100]}"

                context.pop("active_thread_id", None)
                context.pop("active_turn_id", None)
                run.context = copy.deepcopy(context)
                flag_modified(run, "context")
                await _commit_with_retry(db)

                if action_error is not None:
                    step_states[step_id].update({
                        "status": "failed",
                        "error": action_error,
                        "finished_at": utcnow().isoformat(),
                    })
                    context.setdefault("steps", {})[step_id] = {
                        "output": action_error,
                        "status": "failed",
                    }
                    run.status = "failed"
                    run.error = f"Step '{step_name}' failed: {action_error}"
                    run.current_step_id = None
                    run.finished_at = utcnow()
                    break

                context.setdefault("steps", {})[step_id] = {
                    "output": output_text,
                    "status": "completed",
                }
                step_states[step_id].update({
                    "status": "completed",
                    "output": output_text,
                    "finished_at": utcnow().isoformat(),
                })

                _advance_next_step(run, context, step, "out")

            elif step_type == "condition":
                if _is_legacy_condition(step):
                    target_path = step.get("target", "")
                    target_val = resolve_context_target(context, target_path)
                    operator = step.get("operator", "contains")
                    expected = step.get("value", "")

                    if not target_path or not has_context_target(context, target_path):
                        action_error = f"Condition target '{target_path or '(empty)'}' is missing."
                        step_states[step_id].update({
                            "status": "failed",
                            "error": action_error,
                            "finished_at": utcnow().isoformat(),
                        })
                        run.status = "failed"
                        run.error = f"Step '{step_name}' failed: {action_error}"
                        run.current_step_id = None
                        run.finished_at = utcnow()
                        break

                    passed = evaluate_condition(target_val, operator, expected)
                    port_name = "true" if passed else "false"
                    branch_targets = _advance_next_step(run, context, step, port_name)
                    next_branch = branch_targets[0] if branch_targets else None

                    step_states[step_id].update({
                        "status": "completed",
                        "result": passed,
                        "branch": "yes" if passed else "no",
                        "branch_taken": next_branch,
                        "target_value": str(target_val) if target_val is not None else None,
                        "finished_at": utcnow().isoformat(),
                    })
                else:
                    rule_template = _clean_optional_str(step.get("rule")) or ""
                    missing_values = missing_template_values(rule_template, context)
                    action_error = (
                        "Missing workflow values: " + ", ".join(sorted(set(missing_values)))
                        if missing_values
                        else None
                    )
                    input_text = _condition_input_text(context, step_states, workflow_steps, step_id)
                    branch: str | None = None
                    if action_error is None:
                        rendered_rule = render_template(rule_template, context)
                        prompt = condition_prompt(rendered_rule, input_text)
                        if rt is not None:
                            run.context = context
                            run.step_states = step_states
                            run.updated_at = utcnow()
                            flag_modified(run, "step_states")
                            flag_modified(run, "context")
                            await _commit_with_retry(db)
                            try:
                                reply_text, turn_error, _, _ = await _run_turn_to_completion(
                                    db,
                                    rt,
                                    step,
                                    prompt=prompt,
                                    title=f"Workflow: {step_name}",
                                    approval_mode="plan",
                                    run=run,
                                    context=context,
                                )
                                if turn_error is not None:
                                    action_error = f"Condition evaluation failed: {turn_error}"
                                else:
                                    branch = parse_condition_answer(reply_text or "")
                                    if branch is None:
                                        action_error = "Condition could not decide Yes or No from the model reply."
                            except asyncio.CancelledError:
                                raise
                            except Exception as e:
                                action_error = f"Condition evaluation failed: {e}"
                        else:
                            branch = "yes" if input_text.strip() else "no"
                        context.pop("active_thread_id", None)
                        context.pop("active_turn_id", None)
                        run.context = copy.deepcopy(context)
                        flag_modified(run, "context")
                        await _commit_with_retry(db)

                    if action_error is not None or branch is None:
                        err = action_error or "Condition could not decide Yes or No."
                        step_states[step_id].update({
                            "status": "failed",
                            "error": err,
                            "finished_at": utcnow().isoformat(),
                        })
                        run.status = "failed"
                        run.error = f"Step '{step_name}' failed: {err}"
                        run.current_step_id = None
                        run.finished_at = utcnow()
                        break

                    passed = branch == "yes"
                    port_name = "true" if passed else "false"
                    branch_targets = _advance_next_step(run, context, step, port_name)
                    next_branch = branch_targets[0] if branch_targets else None
                    context.setdefault("steps", {})[step_id] = {
                        "output": input_text,
                        "status": "completed",
                        "result": passed,
                        "branch": branch,
                    }
                    step_states[step_id].update({
                        "status": "completed",
                        "result": passed,
                        "branch": branch,
                        "branch_taken": next_branch,
                        "output": input_text,
                        "finished_at": utcnow().isoformat(),
                    })

            elif step_type == "approval":
                prompt_template = step.get("prompt", "")
                missing_values = missing_template_values(prompt_template, context)
                if missing_values:
                    action_error = "Missing workflow values: " + ", ".join(sorted(set(missing_values)))
                    step_states[step_id].update({
                        "status": "failed",
                        "error": action_error,
                        "finished_at": utcnow().isoformat(),
                    })
                    run.status = "failed"
                    run.error = f"Step '{step_name}' failed: {action_error}"
                    run.current_step_id = None
                    run.finished_at = utcnow()
                    break
                prompt = render_template(prompt_template, context)
                timeout_minutes = int(step.get("timeout_minutes", 60))
                approval_edges = step_outgoing_edges(step)

                run.status = "waiting_approval"
                run.pending_approval = {
                    "step_id": step_id,
                    "name": step_name,
                    "prompt": prompt,
                    "timeout_minutes": timeout_minutes,
                    "on_approve": step.get("on_approve"),
                    "on_reject": step.get("on_reject"),
                    "edges": approval_edges,
                    "requested_at": utcnow().isoformat(),
                }
                step_states[step_id].update({
                    "status": "waiting_approval",
                    "prompt": prompt,
                })
                break

            elif step_type in ("trigger", "note", "shape", "section", "text"):
                step_states[step_id].update({
                    "status": "completed",
                    "output": (
                        f"Trigger fired ({step.get('trigger_type', 'manual')})"
                        if step_type == "trigger"
                        else step.get("text", "")
                        if step_type == "text"
                        else step.get("prompt", "")
                    ),
                    "finished_at": utcnow().isoformat(),
                })
                _advance_next_step(run, context, step, "out")

            elif step_type == "end":
                end_status = step.get("status", "completed")
                message_template = step.get("message", "")
                missing_values = missing_template_values(message_template, context)
                if missing_values:
                    action_error = "Missing workflow values: " + ", ".join(sorted(set(missing_values)))
                    step_states[step_id].update({
                        "status": "failed",
                        "error": action_error,
                        "finished_at": utcnow().isoformat(),
                    })
                    run.status = "failed"
                    run.error = f"Step '{step_name}' failed: {action_error}"
                    run.finished_at = utcnow()
                    run.current_step_id = None
                    break
                message = render_template(message_template, context)
                step_states[step_id].update({
                    "status": end_status,
                    "message": message,
                    "finished_at": utcnow().isoformat(),
                })
                if end_status == "failed":
                    context.pop("_pending_steps", None)
                    run.status = "failed"
                    run.error = message
                    run.finished_at = utcnow()
                    run.current_step_id = None
                    break
                next_pending = _pop_pending_step(run, context)
                if not next_pending:
                    run.status = end_status
                    run.error = None
                    run.finished_at = utcnow()
                    break

        if iteration >= max_iterations and run.status == "running":
            run.status = "failed"
            run.error = "Workflow execution exceeded maximum loop limit (possible cycle)"
            run.finished_at = utcnow()

        run.context = copy.deepcopy(context)
        run.step_states = copy.deepcopy(step_states)
        flag_modified(run, "context")
        flag_modified(run, "step_states")
        run.updated_at = utcnow()
        await _commit_with_retry(db)
        await db.refresh(run)
        return run

    @staticmethod
    async def resolve_approval(
        db: AsyncSession,
        owner_id: str,
        run_id: int,
        decision: str,
        notes: str | None = None,
        rt: Any = None,
    ) -> WorkflowRun:
        await begin_write(db)
        run = await db.scalar(
            select(WorkflowRun)
            .where(WorkflowRun.id == run_id, WorkflowRun.owner_id == owner_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if run is None:
            raise ValueError("Workflow run not found")
        if run.status != "waiting_approval" or not run.pending_approval:
            raise ValueError("Workflow run is not awaiting approval")

        pending = run.pending_approval
        step_id = pending["step_id"]
        step_states = dict(run.step_states or {})
        requested_at = pending.get("requested_at")
        if requested_at:
            try:
                requested = datetime.fromisoformat(requested_at.replace("Z", "+00:00"))
                if requested.tzinfo is None:
                    requested = requested.replace(tzinfo=timezone.utc)
                expires_at = requested + timedelta(minutes=int(pending.get("timeout_minutes", 60)))
            except (TypeError, ValueError):
                expires_at = None
            if expires_at is not None and utcnow() >= expires_at:
                now = utcnow()
                step_states.setdefault(step_id, {}).update({
                    "status": "timed_out",
                    "finished_at": now.isoformat(),
                })
                run.step_states = step_states
                run.status = "failed"
                run.error = f"Approval timed out at step '{pending.get('name', step_id)}'"
                run.pending_approval = None
                run.current_step_id = None
                run.finished_at = now
                run.updated_at = now
                await _commit_with_retry(db)
                await db.refresh(run)
                return run

        context = copy.deepcopy(run.context or {})
        approval_step = {
            "on_approve": pending.get("on_approve"),
            "on_reject": pending.get("on_reject"),
            "edges": pending.get("edges") or [],
        }

        if decision == "approve":
            step_states.setdefault(step_id, {}).update({
                "status": "approved",
                "decision": "approved",
                "notes": notes,
                "decided_at": utcnow().isoformat(),
            })
            run.status = "running"
            run.pending_approval = None
            run.step_states = step_states
            _advance_next_step(run, context, approval_step, "approve")
            run.context = context
            flag_modified(run, "context")
            flag_modified(run, "step_states")

            if not run.current_step_id:
                await _commit_with_retry(db)
                await db.refresh(run)
            else:
                await _commit_with_retry(db)
                await WorkflowService.step_run(db, run.id, rt=rt)
                await db.refresh(run)

        elif decision == "reject":
            step_states.setdefault(step_id, {}).update({
                "status": "rejected",
                "decision": "rejected",
                "notes": notes,
                "decided_at": utcnow().isoformat(),
            })
            reject_targets = [
                edge["target_step_id"]
                for edge in step_outgoing_edges(approval_step)
                if edge["port"] == "reject"
            ]
            run.pending_approval = None
            run.step_states = step_states

            if reject_targets:
                run.status = "running"
                _advance_next_step(run, context, approval_step, "reject")
                run.context = context
                flag_modified(run, "context")
                flag_modified(run, "step_states")
                await _commit_with_retry(db)
                await WorkflowService.step_run(db, run.id, rt=rt)
                await db.refresh(run)
            else:
                context.pop("_pending_steps", None)
                run.context = context
                flag_modified(run, "context")
                flag_modified(run, "step_states")
                run.status = "cancelled"
                run.error = f"Workflow rejected at approval step '{pending.get('name', step_id)}'"
                run.finished_at = utcnow()
                run.current_step_id = None
                await _commit_with_retry(db)
                await db.refresh(run)
        else:
            raise ValueError("Invalid decision; must be 'approve' or 'reject'")

        return run

    @staticmethod
    async def expire_approvals(db: AsyncSession, owner_id: str, now: datetime | None = None) -> list[int]:
        now = now or utcnow()
        if now.tzinfo is None:
            now = now.replace(tzinfo=timezone.utc)
        await begin_write(db)
        rows = await db.scalars(
            select(WorkflowRun)
            .where(WorkflowRun.owner_id == owner_id, WorkflowRun.status == "waiting_approval")
            .with_for_update()
        )
        expired: list[int] = []
        for run in rows.all():
            pending = run.pending_approval or {}
            try:
                requested = datetime.fromisoformat(str(pending["requested_at"]).replace("Z", "+00:00"))
                if requested.tzinfo is None:
                    requested = requested.replace(tzinfo=timezone.utc)
                deadline = requested + timedelta(
                    minutes=int(pending.get("timeout_minutes", 60))
                )
            except (KeyError, TypeError, ValueError):
                continue
            if deadline > now:
                continue
            step_id = pending.get("step_id")
            states = copy.deepcopy(run.step_states or {})
            if step_id:
                states.setdefault(step_id, {}).update({"status": "timed_out", "finished_at": now.isoformat()})
            run.step_states = states
            run.status = "failed"
            run.error = f"Approval timed out at step '{pending.get('name', step_id or 'approval')}'"
            run.pending_approval = None
            run.current_step_id = None
            run.finished_at = now
            run.updated_at = now
            expired.append(run.id)
        if expired:
            await _commit_with_retry(db)
        return expired

    @staticmethod
    async def cancel_run(db: AsyncSession, owner_id: str, run_id: int, rt: Any = None) -> WorkflowRun:
        await begin_write(db)
        run = await db.scalar(
            select(WorkflowRun)
            .where(WorkflowRun.id == run_id, WorkflowRun.owner_id == owner_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if run is None:
            raise ValueError("Workflow run not found")
        if run.status in ("completed", "failed", "cancelled"):
            return run

        current_step_id = run.current_step_id
        states = copy.deepcopy(run.step_states or {})
        if current_step_id and current_step_id in states:
            states[current_step_id].update({"status": "cancelled", "finished_at": utcnow().isoformat()})
        run.step_states = states
        run.status = "cancelled"
        run.finished_at = utcnow()
        run.pending_approval = None
        run.current_step_id = None
        run.updated_at = utcnow()
        active_thread_id = (run.context or {}).get("active_thread_id")
        await db.commit()
        await db.refresh(run)
        task = WorkflowService._active_run_tasks.get(WorkflowService.run_task_key(owner_id, run.id))
        if task is not None and not task.done():
            task.cancel()
        if rt is not None and isinstance(active_thread_id, int):
            try:
                await asyncio.wait_for(rt.stop_turn(active_thread_id), timeout=5)
            except Exception:  # noqa: BLE001
                logger.debug("workflow run had no active assistant turn to stop", extra={"run_id": run.id})
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), timeout=5)
            except TimeoutError:
                logger.warning("cancelled workflow task did not stop promptly", extra={"run_id": run.id})
        return run

    @staticmethod
    async def rotate_webhook_secret(
        db: AsyncSession, owner_id: str, workflow_id: int, step_id: str
    ) -> tuple[Workflow, str]:
        """Replace the webhook credential and return its plaintext exactly once."""
        await begin_write(db)
        workflow = await db.scalar(
            select(Workflow)
            .where(Workflow.id == workflow_id, Workflow.owner_id == owner_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if workflow is None:
            raise ValueError("Workflow not found")
        trigger = next(
            (step for step in (workflow.steps or [])
             if step.get("id") == step_id and step.get("type") == "trigger"),
            None,
        )
        if trigger is None or trigger.get("trigger_type") != "webhook":
            raise ValueError("Webhook trigger not found")
        secret = secrets.token_urlsafe(32)
        spec = copy.deepcopy(workflow.trigger_spec or {})
        hashes = dict(spec.get("webhook_secret_hashes") or {})
        hashes[step_id] = hashlib.sha256(secret.encode("utf-8")).hexdigest()
        spec["webhook_secret_hashes"] = hashes
        workflow.trigger_spec = spec
        workflow.updated_at = utcnow()
        flag_modified(workflow, "trigger_spec")
        await _commit_with_retry(db)
        await db.refresh(workflow)
        return workflow, secret

    @staticmethod
    async def accept_webhook(
        db: AsyncSession,
        workflow_id: int,
        secret: str | None,
        payload: dict[str, Any],
        *,
        delivery_id: str | None = None,
        rt: Any = None,
    ) -> tuple[WorkflowRun, bool]:
        """Verify a signed workflow delivery and start it once per idempotency key."""
        if delivery_id is not None and not re.fullmatch(r"[\x21-\x7e]{1,128}", delivery_id):
            raise ValueError("Idempotency-Key must be 1–128 printable ASCII characters without spaces")
        await begin_write(db)
        workflow = await db.scalar(
            select(Workflow)
            .where(Workflow.id == workflow_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if workflow is None:
            raise PermissionError("Unknown webhook or wrong secret")
        webhook_triggers = [
            step for step in (workflow.steps or [])
            if step.get("type") == "trigger" and step.get("trigger_type") == "webhook"
        ]
        hashes = (workflow.trigger_spec or {}).get("webhook_secret_hashes") or {}
        stored_hash = next((hashes.get(step.get("id")) for step in webhook_triggers), None)
        actual_hash = hashlib.sha256((secret or "").encode("utf-8")).hexdigest()
        if stored_hash is None or not hmac.compare_digest(str(stored_hash), actual_hash):
            raise PermissionError("Unknown webhook or wrong secret")
        if workflow.paused:
            raise RuntimeError("This workflow is paused")

        payload_hash = hashlib.sha256(
            json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        delivery_hash = hashlib.sha256(delivery_id.encode("ascii")).hexdigest() if delivery_id else None
        if delivery_hash:
            previous_runs = await db.scalars(
                select(WorkflowRun)
                .where(WorkflowRun.workflow_id == workflow_id)
                .order_by(desc(WorkflowRun.id))
            )
            for previous in previous_runs.all():
                receipt = (previous.context or {}).get("_webhook_delivery") or {}
                if receipt.get("id_hash") == delivery_hash:
                    if receipt.get("payload_hash") != payload_hash:
                        raise RuntimeError("Idempotency-Key was already used with a different payload")
                    return previous, True

        active_run_id = await db.scalar(
            select(WorkflowRun.id)
            .where(
                WorkflowRun.workflow_id == workflow_id,
                WorkflowRun.status.in_(("running", "waiting_approval")),
            )
            .limit(1)
        )
        if active_run_id is not None:
            raise RuntimeError("This workflow already has an active run")

        run = await WorkflowService.start_run(
            db,
            workflow.owner_id,
            workflow_id,
            input_data=payload,
            trigger="webhook",
            rt=rt,
            background=rt is not None,
            delivery_id_hash=delivery_hash,
            delivery_payload_hash=payload_hash if delivery_hash else None,
        )
        return run, False

    @staticmethod
    async def recover_orphaned_runs(db: AsyncSession, owner_id: str) -> list[int]:
        """Fail runs interrupted by process loss; approval waits remain resumable."""
        rows = await db.scalars(
            select(WorkflowRun).where(
                WorkflowRun.owner_id == owner_id,
                WorkflowRun.status == "running",
            )
        )
        recovered: list[int] = []
        now = utcnow()
        for run in rows.all():
            error = "Workflow run was interrupted when the backend stopped. Start a new run to continue."
            states = copy.deepcopy(run.step_states or {})
            if run.current_step_id and run.current_step_id in states:
                states[run.current_step_id].update({
                    "status": "failed",
                    "error": error,
                    "finished_at": now.isoformat(),
                })
            run.step_states = states
            run.status = "failed"
            run.error = error
            run.current_step_id = None
            run.finished_at = now
            run.updated_at = now
            recovered.append(run.id)
        if recovered:
            await _commit_with_retry(db)
        return recovered

    @staticmethod
    async def run_single_step(
        db: AsyncSession,
        owner_id: str,
        workflow_id: int,
        step_id: str,
        input_data: dict[str, Any] | None = None,
        rt: Any = None,
    ) -> dict[str, Any]:
        workflow = await WorkflowService.get_workflow(db, owner_id, workflow_id)
        if workflow is None:
            raise ValueError("Workflow not found")
        step = next((s for s in (workflow.steps or []) if s.get("id") == step_id), None)
        if step is None:
            raise ValueError(f"Step '{step_id}' not found")

        step_type = step.get("type", "action")
        step_name = step.get("name", step_id)
        provided_input = dict(input_data or {})
        step_outputs = provided_input.pop("_workflow_steps", {})
        if not isinstance(step_outputs, dict):
            raise ValueError("_workflow_steps must be an object of prior step outputs")
        context = {"input": provided_input, "steps": step_outputs}
        prompt_template = step.get("prompt", "")
        system_prompt_template = step.get("system_prompt") or ""
        missing_values = missing_template_values(prompt_template, context)
        missing_values.extend(missing_template_values(system_prompt_template, context))
        if missing_values:
            raise ValueError("Missing workflow values: " + ", ".join(sorted(set(missing_values))))
        prompt = render_template(prompt_template, context)
        if system_prompt_template:
            prompt = f"System prompt:\n{render_template(system_prompt_template, context)}\n\nTask:\n{prompt}"

        if rt is not None and step_type in ("action", "llm", "agent"):
            from app.services.thread_runtime import (
                AgentArchived,
                EngineModelInvalid,
                UnknownAgent,
                UnknownProvider,
            )

            try:
                thread = await _create_step_thread(
                    rt, step, title=f"Workflow Step Test: {step_name}"
                )
            except (UnknownProvider, EngineModelInvalid, UnknownAgent, AgentArchived) as exc:
                raise ValueError(str(exc)) from None
            thread_id = thread.id
            turn = await rt.send_turn(
                thread_id,
                prompt,
                approval_mode=step.get("approval_mode", "ask"),
                team_origin="workflow",
            )
            turn_id = turn.id
            max_wait = 180
            waited = 0.0
            poll_interval = 0.5
            output_text = ""
            while waited < max_wait:
                await asyncio.sleep(poll_interval)
                waited += poll_interval
                await release_snapshot(db)
                db.expire_all()
                turn_row = await db.scalar(select(Turn).where(Turn.id == turn_id))
                if turn_row and turn_row.status != "running":
                    output_text = turn_row.result or (turn_row.error if turn_row.status == "failed" else "Completed.")
                    return {
                        "step_id": step_id,
                        "status": turn_row.status,
                        "output": output_text,
                        "thread_id": thread_id,
                        "turn_id": turn_id,
                    }
            return {
                "step_id": step_id,
                "status": "timeout",
                "output": f"Step turn {turn_id} timed out.",
                "thread_id": thread_id,
                "turn_id": turn_id,
            }
        elif step_type == "condition":
            if _is_legacy_condition(step):
                target_path = step.get("target", "")
                target_val = resolve_context_target(context, target_path)
                operator = step.get("operator", "contains")
                expected = step.get("value", "")
                passed = evaluate_condition(target_val, operator, expected)
                return {
                    "step_id": step_id,
                    "status": "completed",
                    "result": passed,
                    "branch": "yes" if passed else "no",
                    "output": f"Condition evaluated to: {'Yes' if passed else 'No'}",
                }
            rule_template = _clean_optional_str(step.get("rule")) or ""
            missing_rule = missing_template_values(rule_template, context)
            if missing_rule:
                raise ValueError("Missing workflow values: " + ", ".join(sorted(set(missing_rule))))
            input_text = _condition_input_text(context, {}, workflow.steps or [], step_id)
            prompt = condition_prompt(render_template(rule_template, context), input_text)
            if rt is not None:
                from app.services.thread_runtime import (
                    AgentArchived,
                    EngineModelInvalid,
                    UnknownAgent,
                    UnknownProvider,
                )

                try:
                    reply_text, turn_error, thread_id, turn_id = await _run_turn_to_completion(
                        db,
                        rt,
                        step,
                        prompt=prompt,
                        title=f"Workflow Step Test: {step_name}",
                        approval_mode="plan",
                    )
                except (UnknownProvider, EngineModelInvalid, UnknownAgent, AgentArchived) as exc:
                    raise ValueError(str(exc)) from None
                if turn_error is not None:
                    return {
                        "step_id": step_id,
                        "status": "failed",
                        "output": turn_error,
                        "thread_id": thread_id,
                        "turn_id": turn_id,
                    }
                branch = parse_condition_answer(reply_text or "")
                if branch is None:
                    return {
                        "step_id": step_id,
                        "status": "failed",
                        "output": "Condition could not decide Yes or No from the model reply.",
                        "thread_id": thread_id,
                        "turn_id": turn_id,
                    }
                return {
                    "step_id": step_id,
                    "status": "completed",
                    "result": branch == "yes",
                    "branch": branch,
                    "output": input_text or f"Condition decided: {branch.capitalize()}",
                    "thread_id": thread_id,
                    "turn_id": turn_id,
                }
            branch = "yes" if input_text.strip() else "no"
            return {
                "step_id": step_id,
                "status": "completed",
                "result": branch == "yes",
                "branch": branch,
                "output": input_text or f"Condition decided: {branch.capitalize()}",
            }
        elif step_type == "trigger":
            return {
                "step_id": step_id,
                "status": "completed",
                "output": f"Trigger '{step_name}' ({step.get('trigger_type', 'manual')}) fired successfully.",
            }
        elif step_type == "note":
            return {
                "step_id": step_id,
                "status": "completed",
                "output": step.get("prompt", ""),
            }
        else:
            return {
                "step_id": step_id,
                "status": "completed",
                "output": f"Simulated output for {step_name}: {prompt}",
            }
