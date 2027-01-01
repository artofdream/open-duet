"""Running a saved workflow from a message, and listing its last runs.

Glue between the saved file (agent_workflows), the pure replay core (workflow_replay) and the turn: it checks that
the workflow may run, plans it for this conversation and gives the turn a block of text plus a `workflow.used`
event that keeps the plan. Last runs are read back from those events, and each run is checked against its own
stored plan with the run's trace, so a workflow edited or deleted later cannot change an old result.
"""

import sys
from dataclasses import dataclass

from sqlalchemy import select

from app.db.models import Event, Thread, Turn
from app.services import agent_workflows as workflows
from app.services import thread_store as store
from app.services import workflow_replay as replay
from app.services.agent_memory import redact_json
from app.services.run_trace import build_trace

EVENT = "workflow.used"
RUNS_SHOWN = 10
_SCAN = 200


@dataclass
class Prepared:
    name: str
    revision: str
    values: dict
    planned: list
    block: str


def prepare(thread: Thread, name: str, inputs: dict | None) -> Prepared:
    """Raises WorkflowError (not found, switched off, no agent) or ReplayError (a value that cannot be used)."""
    if thread.agent_id is None:
        raise workflows.WorkflowError(422, "workflow_unavailable", "Recorded runs belong to an agent; this conversation has none.")
    try:
        saved = workflows.read_workflow(thread.agent_id, name)
    except workflows.WorkflowError:
        raise workflows.WorkflowError(422, "workflow_unavailable", f"The recorded run {name!r} is not available.") from None
    if not saved.enabled:
        raise workflows.WorkflowError(422, "workflow_disabled", f"The recorded run {name!r} is switched off. Switch it on before running it.")
    values = replay.check_values(saved.inputs, inputs)
    planned = replay.plan(
        saved.steps, values, workspace=thread.workspace_path or "", provider=thread.provider,
        recorded_provider=saved.provider, host_os=sys.platform, recorded_os=saved.host_os,
    )
    if not planned:
        raise workflows.WorkflowError(422, "workflow_unavailable", f"The recorded run {name!r} has no steps to run.")
    return Prepared(name, saved.revision, values, planned, replay.prompt_block(name, saved.description, planned, values))


def event_data(prepared: Prepared) -> dict:
    return {"name": prepared.name, "revision": prepared.revision, "values": prepared.values, "planned": prepared.planned}


async def list_runs(db, *, owner_id: str, agent_id: int, name: str, limit: int = RUNS_SHOWN) -> list[dict]:
    """The latest runs of one workflow in this agent's conversations, newest first, each compared with its recording."""
    query = (
        select(Event)
        .join(Thread, Thread.id == Event.thread_id)
        .where(Event.type == EVENT, Thread.agent_id == agent_id, Thread.owner_id == owner_id)
        .order_by(Event.id.desc())
        .limit(_SCAN)
    )
    found = [e for e in (await db.execute(query)).scalars() if (e.data or {}).get("name") == name][:limit]
    out = []
    for event in found:
        turn = await db.get(Turn, event.turn_id) if event.turn_id is not None else None
        data = event.data or {}
        run = {
            "thread_id": event.thread_id, "turn_id": event.turn_id, "status": turn.status if turn else "unknown",
            "started_at": turn.started_at if turn else None, "values": redact_json(data.get("values") or {}),
            "revision": data.get("revision"), "verdict": "running", "steps": [], "extra": 0,
        }
        if turn is not None and turn.status != "running":
            events = await store.list_trace_events(db, event.thread_id, turn.id)
            ran = build_trace(events, finished_turns={turn.id})["steps"]
            run.update(replay.compare(data.get("planned") or [], ran))
            if turn.status != "succeeded" and run["verdict"] == "followed":
                run["verdict"] = "deviated"  # the engine's own turn did not finish well, so do not call it followed
        out.append(run)
    return out
