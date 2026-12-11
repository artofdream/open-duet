"""Agent-callable board tools (`board_add`, `board_list`, `board_update`)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import func, select

from app.db.models import Agent, WorkBoard, WorkColumn, WorkItem
from app.db.transactions import begin_write
from app.services import (
    inbox_events,
    notification_feed,
    work_board_rules,
    work_events,
    work_planner,
)
from app.team import service as team_service


async def call(rt: Any, run: Any, name: str, args: dict) -> dict:
    owner = rt.owner_id
    if name == "board_list":
        state = args.get("state")
        async with rt.session() as db:
            board = await work_planner.default_board(db, owner)
            cols = {
                c.id: c.key
                for c in (await db.scalars(select(WorkColumn).where(WorkColumn.board_id == board.id))).all()
            }
            items = (
                await db.scalars(
                    select(WorkItem)
                    .where(
                        WorkItem.owner_id == owner,
                        WorkItem.board_id == board.id,
                        WorkItem.archived.is_(False),
                    )
                    .order_by(WorkItem.id)
                    .limit(100)
                )
            ).all()
        out = []
        for it in items:
            col_key = cols.get(it.column_id, "backlog")
            if state and col_key != state:
                continue
            out.append(
                {
                    "id": it.id,
                    "title": it.title,
                    "state": "needs_person" if it.question_text else col_key,
                    "agent_id": it.holder_agent_id or it.agent_id,
                    "needs_ids": it.needs_ids or [],
                    "labels": it.labels or {},
                    "question": it.question_text,
                    "result": it.result_text,
                }
            )
        return {"items": out}

    if name == "board_add":
        specs = args.get("items")
        if not isinstance(specs, list) or not (1 <= len(specs) <= 15):
            raise team_service.TeamError("invalid_input", "Supply 1 to 15 board items.")
        async with rt.session() as db:
            await begin_write(db)
            board = await work_planner.default_board(db, owner)
            cols = {
                c.key: c
                for c in (await db.scalars(select(WorkColumn).where(WorkColumn.board_id == board.id))).all()
            }
            open_count = (
                await db.scalar(
                    select(func.count())
                    .select_from(WorkItem)
                    .where(
                        WorkItem.owner_id == owner,
                        WorkItem.board_id == board.id,
                        WorkItem.archived.is_(False),
                        WorkItem.column_id != cols["done"].id if "done" in cols else True,
                    )
                )
                or 0
            )
            if open_count + len(specs) > work_board_rules.MAX_OPEN_PER_BOARD:
                raise team_service.TeamError(
                    "board_full",
                    f"Board already has {work_board_rules.MAX_OPEN_PER_BOARD} open tasks.",
                )

            existing = {
                it.id: it
                for it in (
                    await db.scalars(
                        select(WorkItem).where(WorkItem.owner_id == owner, WorkItem.board_id == board.id)
                    )
                ).all()
            }
            done_ids = {
                tid for tid, it in existing.items() if "done" in cols and it.column_id == cols["done"].id
            }

            caller_agent_id = getattr(run, "agent_id", None)
            key_to_item: dict[str, WorkItem] = {}
            created: list[dict] = []
            now = datetime.now(UTC)
            for spec in specs:
                if not isinstance(spec, dict) or not str(spec.get("title") or "").strip():
                    raise team_service.TeamError("invalid_input", "Each board item needs a title.")
                title = " ".join(str(spec["title"]).split())[:240]
                brief = str(spec.get("brief") or "").strip()[:50000]
                labels = work_board_rules.validate_labels(spec.get("labels"))
                target_agent_id = spec.get("agent_id")
                if target_agent_id is not None:
                    if type(target_agent_id) is not int:
                        raise team_service.TeamError("invalid_input", "agent_id must be a whole number.")
                    target_agent = await db.get(Agent, target_agent_id)
                    if target_agent is None or target_agent.owner_id != owner:
                        raise team_service.TeamError("invalid_input", f"Agent #{target_agent_id} not found.")
                resolved_needs: list[int] = []
                for ref in spec.get("needs") or []:
                    if isinstance(ref, str) and ref in key_to_item:
                        resolved_needs.append(key_to_item[ref].id)
                    elif isinstance(ref, int) and ref in existing:
                        resolved_needs.append(ref)
                    else:
                        raise team_service.TeamError("invalid_input", f"Unknown dependency reference {ref!r}.")

                target_col = (
                    cols["ready"]
                    if work_board_rules.needs_met(resolved_needs, done_ids) and "ready" in cols
                    else cols.get("waiting") or cols["backlog"]
                )
                pos = await work_planner.next_position(db, board.id, target_col.id)
                item = WorkItem(
                    owner_id=owner,
                    board_id=board.id,
                    column_id=target_col.id,
                    title=title,
                    description=brief,
                    agent_id=target_agent_id,
                    needs_ids=resolved_needs,
                    labels=labels,
                    # An agent may only start work for itself. Anything it files for another agent, or for
                    # whoever is free, waits for a person to move it (a human gate on dispatch).
                    execution_mode=(
                        "auto_dispatch"
                        if caller_agent_id is not None and target_agent_id == caller_agent_id
                        else "manual"
                    ),
                    created_by_kind="agent",
                    created_by_id=str(run.agent_id) if getattr(run, "agent_id", None) else None,
                    position=pos,
                    updated_at=now,
                )
                db.add(item)
                await db.flush()
                work_events.add(db, item, "created", actor="agent")
                existing[item.id] = item
                if isinstance(spec.get("key"), str) and spec["key"].strip():
                    key_to_item[spec["key"].strip()] = item
                created.append({"id": item.id, "title": item.title, "state": target_col.key})
            await db.commit()
        inbox_events.publish(owner, "task.changed", {"added": len(created)})
        return {"created": created}

    if name == "board_update":
        item_id = args.get("item_id")
        move = args.get("move")
        text = str(args.get("text") or "").strip()
        async with rt.session() as db:
            await begin_write(db)
            if type(item_id) is int:
                item = await db.get(WorkItem, item_id)
            else:
                item = await db.scalar(
                    select(WorkItem)
                    .where(WorkItem.owner_id == owner, WorkItem.thread_id == run.thread_id)
                    .limit(1)
                )
            if item is None or item.owner_id != owner:
                await db.rollback()
                raise team_service.TeamError("not_found", "Board task not found for this turn.")
            caller = getattr(run, "agent_id", None)
            mine = (
                item.thread_id is not None and item.thread_id == getattr(run, "thread_id", None)
            ) or caller in (item.holder_agent_id, item.agent_id)
            unassigned = item.holder_agent_id is None and item.agent_id is None
            if not (mine or unassigned):
                # Another agent's task: it settles its own work, and review stays with the person.
                await db.rollback()
                raise team_service.TeamError("forbidden", "That task belongs to another agent.")
            cols = {
                c.key: c
                for c in (await db.scalars(select(WorkColumn).where(WorkColumn.board_id == item.board_id))).all()
            }
            now = datetime.now(UTC)
            if move == "done":
                if "done" in cols:
                    item.column_id = cols["done"].id
                item.completed_at = now
                item.holder_agent_id = None
                item.holder_since = None
                item.question_text = None
                item.question_asked_at = None
                item.later_at = None
                item.later_note = None
                if text:
                    item.result_text = text[:2000]
                work_events.add(db, item, "completed", actor="agent", detail=item.result_text)
                await work_planner.promote_dependents(db, owner, item.board_id)
                notification_feed.add(
                    db,
                    owner_id=owner,
                    kind="task_completed",
                    title=f"Completed: {item.title}",
                    body=item.result_text or "Task completed.",
                    thread_id=item.thread_id,
                    agent_id=run.agent_id,
                    work_item_id=item.id,
                    reason="finished",
                    group_kind="activity",
                    dedup_key=f"work_item:{item.id}",
                )
            elif move == "failed":
                target = cols.get("waiting") or cols.get("backlog")
                if target is not None:
                    item.column_id = target.id
                item.holder_agent_id = None
                item.holder_since = None
                item.result_text = text[:2000] if text else "Task failed."
                work_events.add(db, item, "failed", actor="agent", detail=item.result_text)
                notification_feed.add(
                    db,
                    owner_id=owner,
                    kind="task_failed",
                    title=f"Failed: {item.title}",
                    body=item.result_text,
                    thread_id=item.thread_id,
                    agent_id=run.agent_id,
                    work_item_id=item.id,
                    reason="notice",
                    group_kind="for_you",
                    dedup_key=f"work_item:{item.id}",
                )
            elif move == "ask":
                if not text:
                    await db.rollback()
                    raise team_service.TeamError("invalid_input", "Provide the question text in `text`.")
                wait_col = cols.get("waiting")
                if wait_col is not None:
                    item.column_id = wait_col.id
                item.question_text = text[:2000]
                item.question_asked_at = now
                item.later_at = None
                item.later_note = None
                work_events.add(db, item, "asked_person", actor="agent", detail=item.question_text)
            elif move == "later":
                try:
                    minutes = int(args.get("minutes") or 5)
                except (TypeError, ValueError):
                    await db.rollback()
                    raise team_service.TeamError("invalid_input", "minutes must be a whole number.") from None
                if minutes < 1 or minutes > work_board_rules.MAX_LATER_MINUTES:
                    await db.rollback()
                    raise team_service.TeamError("invalid_input", "minutes must be between 1 and 1440.")
                if item.later_count >= work_board_rules.MAX_LATERS:
                    await db.rollback()
                    raise team_service.TeamError("limit", "Later limit reached on this task.")
                item.later_at = now + timedelta(minutes=minutes)
                item.later_note = text[:2000] or "Check progress."
                item.later_count += 1
                work_events.add(db, item, "later", actor="agent", detail=f"{minutes}m: {item.later_note}")
            elif move == "release":
                if "ready" in cols:
                    item.column_id = cols["ready"].id
                item.holder_agent_id = None
                item.holder_since = None
                item.question_text = None
                item.question_asked_at = None
                work_events.add(db, item, "released", actor="agent")
            elif isinstance(args.get("labels"), dict):
                item.labels = work_board_rules.validate_labels(args["labels"])
                work_events.add(db, item, "labeled", actor="agent")
            else:
                await db.rollback()
                raise team_service.TeamError("invalid_input", "Unknown board_update move.")
            item.revision += 1
            item.updated_at = now
            await db.commit()
        inbox_events.publish(owner, "inbox.changed", {"work_item_id": item.id})
        inbox_events.publish(owner, "task.changed", {"work_item_id": item.id})
        return {"ok": True, "item_id": item.id, "move": move}

    raise team_service.TeamError("unknown_tool", "Unknown board tool.")
