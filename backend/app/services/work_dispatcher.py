"""Background dispatcher and lease recovery for auto-dispatched WorkItem tasks."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.db.models import Agent, Thread, Turn, WorkColumn, WorkItem
from app.db.transactions import begin_write
from app.services import (
    inbox_events,
    notification_feed,
    work_board_rules,
    work_events,
    work_planner,
)

logger = get_logger(__name__)

LEASE_GRACE_SECONDS = 30


async def _free_agents(
    db: AsyncSession, owner_id: str, team_id: int | None = None
) -> list[Agent]:
    query = select(Agent).where(
        Agent.owner_id == owner_id, Agent.archived_at.is_(None)
    )
    if team_id is not None:
        query = query.where(Agent.team_id == team_id)
    agents = list((await db.scalars(query.order_by(Agent.id))).all())

    busy_agent_ids = set(
        (
            await db.scalars(
                select(Thread.agent_id)
                .join(Turn, Turn.thread_id == Thread.id)
                .where(
                    Thread.owner_id == owner_id,
                    Thread.agent_id.is_not(None),
                    Turn.status == "running",
                )
            )
        ).all()
    )
    held_ids = set(
        (
            await db.scalars(
                select(WorkItem.holder_agent_id).where(
                    WorkItem.owner_id == owner_id,
                    WorkItem.archived.is_(False),
                    WorkItem.holder_agent_id.is_not(None),
                    WorkItem.later_at.is_(None),
                    WorkItem.question_text.is_(None),
                )
            )
        ).all()
    )
    blocked = busy_agent_ids | held_ids
    return [a for a in agents if a.id not in blocked]


def _build_brief(item: WorkItem, dep_results: list[tuple[int, str, str | None]]) -> str:
    parts = [f"Task #{item.id}: {item.title}"]
    if item.description and item.description.strip():
        parts.append(item.description.strip())
    if dep_results:
        dep_lines = []
        for did, title, res in dep_results:
            summary = res.strip() if res else "Completed"
            dep_lines.append(f"- #{did} ({title}): {summary}")
        parts.append("Completed prerequisites:\n" + "\n".join(dep_lines))
    parts.append(
        "Use `board_update` when finished (`move='done'` with `text`), "
        "if blocked waiting for human clarification (`move='ask'` with `text`), "
        "or to check back later (`move='later'` with `minutes` and `text`)."
    )
    return "\n\n".join(parts)


async def tick(rt: Any) -> int:
    """Promote ready dependents, reconcile stalled holds, wake due `later_at`
    items, and auto-dispatch ready `auto_dispatch` tasks."""
    now = datetime.now(UTC)
    started = 0
    owner = rt.owner_id
    pending_starts: list[tuple[int, int, str]] = []

    async with rt.session() as db:
        await begin_write(db)
        boards = (
            await db.scalars(
                select(WorkItem.board_id)
                .where(WorkItem.owner_id == owner, WorkItem.archived.is_(False))
                .distinct()
            )
        ).all()
        for board_id in boards:
            await work_planner.promote_dependents(db, owner, board_id)

        all_cols = (
            await db.scalars(
                select(WorkColumn).where(WorkColumn.board_id.in_(boards or [0]))
            )
        ).all()
        col_by_id = {c.id: c for c in all_cols}
        cols_by_board: dict[int, dict[str, WorkColumn]] = {}
        for c in all_cols:
            cols_by_board.setdefault(c.board_id, {})[c.key] = c

        items = list(
            (
                await db.scalars(
                    select(WorkItem)
                    .where(WorkItem.owner_id == owner, WorkItem.archived.is_(False))
                    .order_by(WorkItem.position, WorkItem.id)
                )
            ).all()
        )
        items_by_id = {it.id: it for it in items}

        # 1. Reconcile active held turns whose run finished without settling
        for it in items:
            col = col_by_id.get(it.column_id)
            if (
                not col
                or col.key != "doing"
                or it.execution_mode != "auto_dispatch"
                or it.holder_agent_id is None
                or it.later_at is not None
                or it.question_text is not None
            ):
                continue
            if it.holder_since and (now - (it.holder_since.replace(tzinfo=UTC) if it.holder_since.tzinfo is None else it.holder_since)) < timedelta(seconds=LEASE_GRACE_SECONDS):
                continue
            if it.thread_id is None:
                continue
            latest_turn = await db.scalar(
                select(Turn)
                .where(Turn.thread_id == it.thread_id)
                .order_by(Turn.id.desc())
                .limit(1)
            )
            if latest_turn is not None and latest_turn.status == "running":
                continue
            # latest_turn None: the start failed or the thread is gone; release the hold below.
            turn_status = latest_turn.status if latest_turn is not None else "never_started"
            turn_error = latest_turn.error if latest_turn is not None else None

            bcols = cols_by_board.get(it.board_id, {})
            if latest_turn is not None and latest_turn.status == "succeeded":
                review_col = bcols.get("review") or bcols.get("done")
                if review_col is not None:
                    it.column_id = review_col.id
                it.result_text = (latest_turn.result or "").strip()[:2000] or it.result_text
                if review_col and review_col.key == "done":
                    it.completed_at = now
                settled_agent_id = it.holder_agent_id or it.agent_id
                it.holder_agent_id = None
                it.holder_since = None
                it.revision += 1
                it.updated_at = now
                work_events.add(db, it, "turn_settled", detail=turn_status)
                notification_feed.add(
                    db,
                    owner_id=owner,
                    kind="task_completed",
                    title=f"Task ready for review: {it.title}",
                    body=it.result_text or "Agent completed its run.",
                    thread_id=it.thread_id,
                    agent_id=settled_agent_id,
                    work_item_id=it.id,
                    reason="finished",
                    group_kind="activity",
                    dedup_key=f"work_item:{it.id}",
                )
            else:
                if it.attempts >= work_board_rules.MAX_ATTEMPTS:
                    wait_col = bcols.get("waiting") or bcols.get("backlog")
                    if wait_col is not None:
                        it.column_id = wait_col.id
                    it.result_text = f"Stopped after {it.attempts} attempts ({turn_error or turn_status})."
                    it.holder_agent_id = None
                    it.holder_since = None
                    it.revision += 1
                    it.updated_at = now
                    work_events.add(db, it, "failed", detail=it.result_text)
                    notification_feed.add(
                        db,
                        owner_id=owner,
                        kind="task_failed",
                        title=f"Task stalled: {it.title}",
                        body=it.result_text,
                        thread_id=it.thread_id,
                        agent_id=it.agent_id,
                        work_item_id=it.id,
                        reason="notice",
                        group_kind="for_you",
                        dedup_key=f"work_item:{it.id}",
                    )
                else:
                    ready_col = bcols.get("ready")
                    if ready_col is not None:
                        it.column_id = ready_col.id
                    it.holder_agent_id = None
                    it.holder_since = None
                    it.revision += 1
                    it.updated_at = now
                    work_events.add(db, it, "released", detail="Turn ended without settling; re-queued")

        # 2. Wake due `later_at` tasks
        free = await _free_agents(db, owner)
        free_by_id = {a.id: a for a in free}
        for it in items:
            if it.later_at is None or it.holder_agent_id is None or it.question_text is not None:
                continue
            due = it.later_at.replace(tzinfo=UTC) if it.later_at.tzinfo is None else it.later_at
            if due > now:
                continue
            agent = free_by_id.pop(it.holder_agent_id, None)
            if agent is None or it.thread_id is None:
                continue
            note = it.later_note or "Time to revisit this task."
            it.later_at = None
            it.later_note = None
            it.holder_since = now
            it.revision += 1
            it.updated_at = now
            work_events.add(db, it, "woken", detail=note)
            pending_starts.append((it.id, it.thread_id, f"Follow-up wake reminder: {note}"))

        # 3. Dispatch ready auto_dispatch tasks
        for it in items:
            col = col_by_id.get(it.column_id)
            if (
                not col
                or col.key != "ready"
                or it.execution_mode != "auto_dispatch"
                or it.holder_agent_id is not None
                or it.question_text is not None
            ):
                continue
            bcols = cols_by_board.get(it.board_id, {})
            done_col = bcols.get("done")
            done_ids = {
                other.id for other in items if done_col and other.column_id == done_col.id
            }
            if not work_board_rules.needs_met(it.needs_ids or [], done_ids):
                continue
            if it.agent_id is not None:
                agent = free_by_id.pop(it.agent_id, None)
            else:
                pool = [a for a in free_by_id.values() if it.team_id is None or a.team_id == it.team_id]
                agent = pool[0] if pool else None
                if agent is not None:
                    free_by_id.pop(agent.id, None)
            if agent is None:
                continue

            doing_col = bcols.get("doing")
            if doing_col is not None:
                it.column_id = doing_col.id
            it.holder_agent_id = agent.id
            it.holder_since = now
            it.attempts += 1
            it.revision += 1
            it.updated_at = now
            dep_results = []
            for nid in it.needs_ids or []:
                dep = items_by_id.get(nid)
                if dep is not None:
                    dep_results.append((dep.id, dep.title, dep.result_text))
            brief = _build_brief(it, dep_results)

            thread_id = it.thread_id
            if thread_id is None:
                thread = await rt.create_thread(
                    provider=agent.provider,
                    model=agent.model,
                    title=it.title[:60],
                    agent_id=agent.id,
                    db=db,  # same transaction: a second writer session would deadlock on SQLite
                )
                thread_id = thread.id
                it.thread_id = thread_id
            work_events.add(db, it, "dispatched", detail=f"Claimed by {agent.name} (attempt {it.attempts})")
            pending_starts.append((it.id, thread_id, brief))

        await db.commit()

    for item_id, tid, prompt_text in pending_starts:
        try:
            await rt.send_turn(tid, prompt_text)
            started += 1
        except Exception:
            logger.exception("auto_dispatch could not start turn", work_item_id=item_id, thread_id=tid)
            await _release_failed_start(rt, item_id)
    if pending_starts:
        inbox_events.publish(owner, "task.changed", {"dispatched": started})
    return started


async def _release_failed_start(rt: Any, item_id: int) -> None:
    """A turn that could not start must not leave the task held, or its agent stays busy forever."""
    try:
        async with rt.session() as db:
            await begin_write(db)
            it = await db.get(WorkItem, item_id)
            if it is None or it.holder_agent_id is None:
                return
            # Stop retrying a start that keeps failing, like a turn that keeps failing.
            key = "waiting" if it.attempts >= work_board_rules.MAX_ATTEMPTS else "ready"
            target = await db.scalar(
                select(WorkColumn).where(WorkColumn.board_id == it.board_id, WorkColumn.key == key)
            )
            if target is None and key == "waiting":
                target = await db.scalar(
                    select(WorkColumn).where(WorkColumn.board_id == it.board_id, WorkColumn.key == "backlog")
                )
            if target is not None:
                it.column_id = target.id
            it.holder_agent_id = None
            it.holder_since = None
            it.revision += 1
            it.updated_at = datetime.now(UTC)
            work_events.add(db, it, "released", detail="Turn could not start; re-queued")
            await db.commit()
    except Exception:
        logger.exception("auto_dispatch could not release a failed start", work_item_id=item_id)
