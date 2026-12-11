"""The worker's end-of-run record is stored as the agent's own report on its routine run."""
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.db.models import Routine, RoutineRun, Thread, Turn
from app.services import routine_service as service
from app.team import management, policy

NOW = datetime(2026, 11, 30, 10, tzinfo=UTC)

GOOD = {
    "outcome": "partial", "spend_usd": 1.2345678, "paid_calls": 4, "produced": "27 scored companies, 20 verified contacts",
    "blocker": "Monthly limit reached", "cost_per_usable_usd": 0.12,
    "funnel": [{"stage": "matched", "count": 958}, {"stage": "passed fit", "count": 27}, {"stage": "verified", "count": 20}],
    "lookups": [{"task": "email-verify", "date": "2026-11-30", "headline": "20 of 21 deliverable", "miss_charged": False},
                {"task": "people-search"}],
}


@pytest.fixture
async def world(db_session):
    db = db_session
    routine = Routine(owner_id="record-owner", agent_id=1, name="Lead list", prompt="Build", schedule_kind="manual", schedule_spec={})
    thread = Thread(owner_id="record-owner", provider="fake", agent_id=1)
    db.add_all([routine, thread])
    await db.flush()
    turn = Turn(thread_id=thread.id, seq=1, prompt_text="Build", status="running", owner_token="owned")
    db.add(turn)
    await db.flush()
    run = RoutineRun(routine_id=routine.id, trigger="schedule", state="running", thread_id=thread.id, turn_id=turn.id)
    db.add(run)
    await db.flush()
    caller = SimpleNamespace(routine_run_id=run.id, turn_id=turn.id, agent_id=1, thread_id=thread.id, owner_token="owned")
    return db, routine, run, turn, caller


async def test_a_valid_record_is_stored_and_normalised(world):
    db, routine, run, _, caller = world
    result = await service.record_run(db, routine.owner_id, caller, GOOD)
    assert result["recorded"] is True
    record = run.outcome_details["record"]
    assert record["outcome"] == "partial" and record["spend_usd"] == 1.2346 and record["paid_calls"] == 4
    assert [s["count"] for s in record["funnel"]] == [958, 27, 20]
    assert record["lookups"][1] == {"task": "people-search", "date": None, "headline": None, "miss_charged": None}
    assert record["recorded_at"]


async def test_the_last_record_replaces_the_earlier_one_and_keeps_other_details(world):
    db, routine, run, _, caller = world
    await service.report_outcome(db, routine.owner_id, caller, "no_change")
    await service.record_run(db, routine.owner_id, caller, {"outcome": "done"})
    await service.record_run(db, routine.owner_id, caller, {"outcome": "failed", "blocker": "No data"})
    assert run.outcome_details["record"]["outcome"] == "failed"
    assert run.outcome_details["requested"] == "no_change"
    # An outcome request after a record keeps the record.
    await service.report_outcome(db, routine.owner_id, caller, "source_failed", "Source down")
    assert run.outcome_details["record"]["outcome"] == "failed" and run.outcome_details["requested"] == "source_failed"


@pytest.mark.parametrize("bad", [
    {}, {"outcome": "great"}, {"outcome": "done", "spend_usd": -1}, {"outcome": "done", "spend_usd": True},
    {"outcome": "done", "paid_calls": 1.5}, {"outcome": "done", "extra": 1},
    {"outcome": "done", "funnel": [{"stage": "a", "count": -1}]},
    {"outcome": "done", "funnel": [{"stage": "a", "count": 1}] * 13},
    {"outcome": "done", "funnel": [{"stage": "", "count": 1}]},
    {"outcome": "done", "funnel": [{"stage": "a", "count": 1, "extra": 2}]},
    {"outcome": "done", "lookups": [{"task": "x"}] * 21},
    {"outcome": "done", "lookups": [{"date": "2026-11-30"}]},
    {"outcome": "done", "lookups": [{"task": "x", "miss_charged": "yes"}]},
    {"outcome": "done", "produced": "x" * 301},
])
async def test_invalid_records_are_refused_and_nothing_is_stored(world, bad):
    db, routine, run, _, caller = world
    with pytest.raises(service.InvalidRoutine):
        await service.record_run(db, routine.owner_id, caller, bad)
    assert not run.outcome_details


async def test_only_the_active_routine_turn_can_record(world):
    db, routine, run, turn, caller = world
    caller.owner_token = "stale"
    with pytest.raises(service.InvalidRoutine):
        await service.record_run(db, routine.owner_id, caller, GOOD)
    caller.owner_token = "owned"
    with pytest.raises(service.InvalidRoutine):
        await service.record_run(db, "someone-else", caller, GOOD)
    run.state = "completed"
    with pytest.raises(service.InvalidRoutine):
        await service.record_run(db, routine.owner_id, caller, GOOD)
    assert not run.outcome_details
    with pytest.raises(service.InvalidRoutine):  # a chat turn has no routine run
        await service.record_run(db, routine.owner_id, SimpleNamespace(routine_run_id=None, turn_id=turn.id, agent_id=1, thread_id=run.thread_id, owner_token="owned"), GOOD)


async def test_the_record_survives_settlement_and_the_verified_spend_stays_separate(world):
    db, routine, run, turn, caller = world
    await service.record_run(db, routine.owner_id, caller, {**GOOD, "spend_usd": 0.01})
    turn.status, turn.result = "succeeded", "Done"
    await service.RoutineScheduler()._settle(db, routine, run, turn, NOW)
    await db.flush()
    stored = (await db.scalars(select(RoutineRun).where(RoutineRun.id == run.id))).one()
    assert stored.outcome_details["record"]["spend_usd"] == 0.01
    assert "spend" not in stored.outcome_details  # nothing was paid, so the ledger adds no line


async def test_settlement_flags_a_record_that_disagrees_with_the_ledger(world):
    db, routine, run, turn, caller = world
    await service.record_run(db, routine.owner_id, caller, {**GOOD, "spend_usd": 0.01, "paid_calls": 4})
    turn.status, turn.result = "succeeded", "Done"
    await service.RoutineScheduler()._settle(db, routine, run, turn, NOW)
    await db.flush()
    stored = (await db.scalars(select(RoutineRun).where(RoutineRun.id == run.id))).one()
    check = stored.outcome_details["record"]["spend_check"]
    assert check["status"] == "mismatch" and check["ledger_cents"] == 0 and check["claimed_calls"] == 4


def test_spend_check_compares_with_the_ledger_and_allows_rounding():
    ledger = {"cents": 233, "calls": 4, "refused": []}
    assert service.spend_check({"spend_usd": 2.33, "paid_calls": 4}, ledger)["status"] == "match"
    assert service.spend_check({"spend_usd": 2.35}, ledger)["status"] == "match"  # within two cents
    assert service.spend_check({"spend_usd": 1.0}, ledger)["status"] == "mismatch"
    assert service.spend_check({"paid_calls": 3}, ledger)["status"] == "mismatch"
    assert service.spend_check({"produced": "x"}, ledger)["status"] == "not_reported"
    assert service.spend_check({"spend_usd": 0, "paid_calls": 0}, None)["status"] == "match"


def test_the_tool_is_listed_allowed_and_routed():
    from app.team import mcp_server

    tool = next(t for t in mcp_server.TOOLS if t["name"] == "routine_record_run")
    assert tool["inputSchema"]["required"] == ["outcome"] and tool["inputSchema"]["additionalProperties"] is False
    assert "routine_record_run" in management.TOOLS
    team = SimpleNamespace(origin="routine", agent_id=1, is_lead=False, configuration_allowed=False, setup_allowed=False, delegation_enabled=False)
    verdict = policy.automatic("mcp__team__routine_record_run", "ask", team, {"outcome": "done"})
    assert verdict == ("allowed", "team_read")
