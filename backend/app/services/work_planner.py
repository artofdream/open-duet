"""Owner-scoped planning CRUD with compare-and-swap revisions. No execution hooks."""
from datetime import UTC, datetime

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError

from app.db.models import Agent, Team, Thread, WorkBoard, WorkColumn, WorkItem
from app.db.transactions import begin_write
from app.schemas.work_item import WorkFields
from app.services import inbox_events, work_board_rules, work_events

COLUMNS = [("backlog", "Backlog"), ("ready", "Ready"), ("doing", "In progress"),
           ("waiting", "Waiting"), ("review", "Review"), ("done", "Done")]


def error(status, message):
    return HTTPException(status_code=status, detail=message)


async def default_board(db, owner):
    await begin_write(db)
    query = select(WorkBoard).where(WorkBoard.owner_id == owner, WorkBoard.key == "default")
    board = await db.scalar(query)
    if board is None:
        try:
            async with db.begin_nested():
                board = WorkBoard(owner_id=owner, key="default", name="My tasks")
                db.add(board)
                await db.flush()
                db.add_all([WorkColumn(board_id=board.id, key=key, name=name, position=i)
                            for i, (key, name) in enumerate(COLUMNS)])
                await db.flush()
        except IntegrityError:
            # Another tab initialized this owner's board first.
            board = await db.scalar(query)
            if board is None:
                raise
    await db.commit()
    return board


async def owned_board(db, owner, board_id):
    board = await db.scalar(select(WorkBoard).where(WorkBoard.id == board_id, WorkBoard.owner_id == owner))
    if board is None:
        raise error(404, "Board not found")
    return board


async def column_for(db, board_id, column_id):
    column = await db.scalar(select(WorkColumn).where(WorkColumn.id == column_id, WorkColumn.board_id == board_id))
    if column is None:
        raise error(422, "Choose a column from this board")
    return column


async def validate_fields(db, owner, data, changed):
    try:
        WorkFields.model_validate({key: value for key, value in data.items() if key in WorkFields.model_fields})
    except ValidationError as exc:
        raise error(422, str(exc)) from None
    if data.get("due_at") and data.get("due_date"):
        raise error(422, "Choose a date-only deadline or a timed deadline")
    if data.get("agent_id") and data.get("team_id"):
        raise error(422, "Assign a task to an agent or a team")
    for field, model in (("agent_id", Agent), ("team_id", Team), ("thread_id", Thread)):
        value = data.get(field)
        if field in changed and value is not None:
            found = await db.scalar(select(model.id).where(model.id == value, model.owner_id == owner))
            if found is None:
                raise error(422, f"The selected {field.removesuffix('_id')} is unavailable")
    if "labels" in changed:
        try:
            data["labels"] = work_board_rules.validate_labels(data.get("labels"))
        except work_board_rules.BoardRuleError as exc:
            raise error(exc.status, str(exc)) from None


async def promote_dependents(db, owner: str, board_id: int) -> int:
    """Move waiting tasks whose every blocker is in `done` into `ready`."""
    cols = {
        c.key: c
        for c in (await db.scalars(select(WorkColumn).where(WorkColumn.board_id == board_id))).all()
    }
    waiting_col = cols.get("waiting")
    ready_col = cols.get("ready")
    done_col = cols.get("done")
    if not waiting_col or not ready_col or not done_col:
        return 0
    all_items = (
        await db.scalars(
            select(WorkItem).where(WorkItem.board_id == board_id, WorkItem.owner_id == owner)
        )
    ).all()
    done_ids = {it.id for it in all_items if it.column_id == done_col.id}
    promoted = 0
    now = datetime.now(UTC)
    for it in all_items:
        if it.archived or it.column_id != waiting_col.id or it.question_text is not None:
            continue
        needs = it.needs_ids or []
        if needs and work_board_rules.needs_met(needs, done_ids):
            it.column_id = ready_col.id
            it.revision += 1
            it.updated_at = now
            work_events.add(db, it, "promoted", detail="Dependencies completed")
            promoted += 1
    return promoted


async def next_position(db, board_id, column_id):
    return (await db.scalar(select(func.max(WorkItem.position)).where(
        WorkItem.board_id == board_id, WorkItem.column_id == column_id)) or 0) + 1


async def create_item(db, owner, data):
    await begin_write(db)
    await owned_board(db, owner, data["board_id"])
    column = await column_for(db, data["board_id"], data["column_id"])
    await validate_fields(db, owner, data, data)
    board_items = {
        it.id: it
        for it in (
            await db.scalars(
                select(WorkItem).where(
                    WorkItem.board_id == data["board_id"], WorkItem.owner_id == owner
                )
            )
        ).all()
    }
    if "needs_ids" in data:
        try:
            data["needs_ids"] = work_board_rules.validate_needs(
                data.get("needs_ids"), board_items=board_items, self_id=None
            )
        except work_board_rules.BoardRuleError as exc:
            raise error(exc.status, str(exc)) from None
    done_col = await db.scalar(
        select(WorkColumn).where(WorkColumn.board_id == data["board_id"], WorkColumn.key == "done")
    )
    waiting_col = await db.scalar(
        select(WorkColumn).where(WorkColumn.board_id == data["board_id"], WorkColumn.key == "waiting")
    )
    done_ids = {tid for tid, it in board_items.items() if done_col and it.column_id == done_col.id}
    if data.get("needs_ids") and waiting_col and column.key in ("backlog", "ready"):
        if not work_board_rules.needs_met(data["needs_ids"], done_ids):
            column = waiting_col
            data["column_id"] = waiting_col.id

    now = datetime.now(UTC)
    item = WorkItem(**data, owner_id=owner, position=await next_position(db, data["board_id"], column.id),
                    completed_at=now if column.key == "done" else None)
    db.add(item)
    await db.flush()
    work_events.add(db, item, "created")
    await db.commit()
    await db.refresh(item)
    inbox_events.publish(owner, "task.changed", {"work_item_id": item.id})
    return item


async def update_item(db, owner, item_id, revision, changes):
    await begin_write(db)
    item = await db.scalar(select(WorkItem).where(WorkItem.id == item_id, WorkItem.owner_id == owner))
    if item is None:
        raise error(404, "Task not found")
    if item.revision != revision:
        raise error(409, "This task changed in another window. Refresh it before saving again.")
    if any(changes.get(key, True) is None for key in ("title", "description", "priority", "timezone", "column_id", "archived", "execution_mode", "approval_mode")):
        raise error(422, "Required task fields cannot be cleared")
    fields = {key: getattr(item, key) for key in WorkFields.model_fields}
    fields.update({key: value for key, value in changes.items() if key in fields})
    # Forms may submit all visible fields. An unchanged, now-deleted link is
    # retained; only choosing a different target requires it to exist today.
    changed_fields = {key for key, value in changes.items() if value != getattr(item, key)}
    await validate_fields(db, owner, fields, changed_fields)
    if "labels" in changed_fields:
        changes["labels"] = fields["labels"]
    if "needs_ids" in changed_fields:
        board_items = {
            it.id: it
            for it in (
                await db.scalars(
                    select(WorkItem).where(WorkItem.board_id == item.board_id, WorkItem.owner_id == owner)
                )
            ).all()
        }
        try:
            changes["needs_ids"] = work_board_rules.validate_needs(
                changes.get("needs_ids"), board_items=board_items, self_id=item.id
            )
        except work_board_rules.BoardRuleError as exc:
            raise error(exc.status, str(exc)) from None
    if "title" in changes:
        changes["title"] = fields["title"].strip()
    moved_to_done = False
    if "column_id" in changes and changes["column_id"] != item.column_id:
        column = await column_for(db, item.board_id, changes["column_id"])
        changes["position"] = await next_position(db, item.board_id, column.id)
        changes["completed_at"] = datetime.now(UTC) if column.key == "done" else None
        moved_to_done = column.key == "done"
        if column.key == "done":
            changes["holder_agent_id"] = None
            changes["holder_since"] = None
            changes["later_at"] = None
            changes["later_note"] = None
            changes["question_text"] = None
            changes["question_asked_at"] = None
    result = await db.execute(update(WorkItem).where(
        WorkItem.id == item_id, WorkItem.owner_id == owner, WorkItem.revision == revision
    ).values(**changes, revision=revision + 1, updated_at=datetime.now(UTC)).execution_options(synchronize_session=False))
    if result.rowcount != 1:
        await db.rollback()
        raise error(409, "This task changed in another window. Refresh it before saving again.")
    work_events.add(db, item, "updated", detail=", ".join(sorted(changes)))
    if moved_to_done:
        await promote_dependents(db, owner, item.board_id)
    await db.commit()
    await db.refresh(item)
    inbox_events.publish(owner, "task.changed", {"work_item_id": item.id})
    return item


async def move_item(
    db,
    rt,
    owner: str,
    item_id: int,
    revision: int,
    move: str,
    *,
    result: str | None = None,
    answer: str | None = None,
) -> WorkItem:
    """Explicit person move on a board item: cancel, reopen, release, done, or answer."""
    await begin_write(db)
    item = await db.scalar(select(WorkItem).where(WorkItem.id == item_id, WorkItem.owner_id == owner))
    if item is None:
        raise error(404, "Task not found")
    if item.revision != revision:
        raise error(409, "This task changed in another window. Refresh it before saving again.")

    cols = {
        c.key: c
        for c in (await db.scalars(select(WorkColumn).where(WorkColumn.board_id == item.board_id))).all()
    }
    now = datetime.now(UTC)
    target_thread_id: int | None = None
    if move == "done":
        done_col = cols.get("done")
        if done_col is not None:
            item.column_id = done_col.id
            item.position = await next_position(db, item.board_id, done_col.id)
        item.completed_at = now
        item.holder_agent_id = None
        item.holder_since = None
        item.question_text = None
        item.question_asked_at = None
        item.later_at = None
        item.later_note = None
        if result is not None and result.strip():
            item.result_text = result.strip()
        work_events.add(db, item, "completed", detail=item.result_text)
        await promote_dependents(db, owner, item.board_id)
    elif move == "cancel":
        backlog_col = cols.get("backlog")
        if backlog_col is not None:
            item.column_id = backlog_col.id
            item.position = await next_position(db, item.board_id, backlog_col.id)
        item.holder_agent_id = None
        item.holder_since = None
        item.question_text = None
        item.question_asked_at = None
        item.later_at = None
        item.later_note = None
        if result is not None and result.strip():
            item.result_text = result.strip()
        work_events.add(db, item, "cancelled", detail=item.result_text)
    elif move == "release":
        ready_col = cols.get("ready")
        if ready_col is not None:
            item.column_id = ready_col.id
            item.position = await next_position(db, item.board_id, ready_col.id)
        item.holder_agent_id = None
        item.holder_since = None
        item.question_text = None
        item.question_asked_at = None
        item.later_at = None
        item.later_note = None
        work_events.add(db, item, "released")
    elif move == "reopen":
        all_items = (
            await db.scalars(select(WorkItem).where(WorkItem.board_id == item.board_id, WorkItem.owner_id == owner))
        ).all()
        done_ids = {it.id for it in all_items if cols.get("done") and it.column_id == cols["done"].id}
        ready_col = cols.get("ready")
        wait_col = cols.get("waiting")
        target_col = ready_col if work_board_rules.needs_met(item.needs_ids or [], done_ids) else wait_col
        if target_col is not None:
            item.column_id = target_col.id
            item.position = await next_position(db, item.board_id, target_col.id)
        item.completed_at = None
        item.holder_agent_id = None
        item.holder_since = None
        item.attempts = 0
        item.question_text = None
        item.question_asked_at = None
        item.later_at = None
        item.later_note = None
        item.later_count = 0
        item.result_text = None
        work_events.add(db, item, "reopened")
    elif move == "answer":
        clean_answer = (answer or "").strip()
        if not clean_answer:
            await db.rollback()
            raise error(422, "Provide an answer before submitting.")
        doing_col = cols.get("doing")
        if doing_col is not None:
            item.column_id = doing_col.id
        item.question_text = None
        item.question_asked_at = None
        item.later_at = None
        item.later_note = None
        item.holder_since = now
        target_thread_id = item.thread_id
        work_events.add(db, item, "answered", detail=clean_answer[:500])

    item.revision += 1
    item.updated_at = now
    await db.commit()
    await db.refresh(item)
    if move == "answer" and target_thread_id is not None and rt is not None:
        await rt.send_turn(target_thread_id, f"Answer from the person: {answer.strip()}")
    inbox_events.publish(owner, "task.changed", {"work_item_id": item.id})
    return item
