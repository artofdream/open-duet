"""Tool validation and direct service execution for the outward MCP gateway (BL-192)."""

import asyncio
import contextlib
from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import live
from app.core import shutdown
from app.db.models.auth import AuthSession
from app.mcp_gateway import access, limits
from app.mcp_gateway.limits import (
    DEFAULT_WAIT_SECONDS,
    MAX_WAIT_SECONDS,
    THREAD_TEXT_MAX_CHARS,
    AuthRevokedError,
    McpToolError,
    event_text_length,
    project_event,
    tracker,
)
from app.mcp_gateway.tools import TOOL_BY_NAME
from app.services import agent_memory, agent_store, conversation_search, thread_store, version_service
from app.services.thread_runtime import (
    AgentArchived,
    EngineModelInvalid,
    NoRunningTurn,
    ProviderUnavailable,
    SessionBroken,
    TurnNotHere,
    UnknownAgent,
    UnknownProvider,
)
from app.services.engine_registry import InvalidModel, UnknownEngine
from app.team.service import TeamError, team_for

WAIT_RECHECK_SECONDS = 5.0


def _validate_int(value, *, minimum: int | None = None, maximum: int | None = None, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise McpToolError(f"Field '{field}' must be an integer.")
    if minimum is not None and value < minimum:
        raise McpToolError(f"Field '{field}' must be at least {minimum}.")
    if maximum is not None and value > maximum:
        raise McpToolError(f"Field '{field}' must be at most {maximum}.")
    return value


def _validate_number(value, *, minimum: float | None = None, maximum: float | None = None, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise McpToolError(f"Field '{field}' must be a number.")
    num = float(value)
    if minimum is not None and num < minimum:
        raise McpToolError(f"Field '{field}' must be at least {minimum}.")
    if maximum is not None and num > maximum:
        raise McpToolError(f"Field '{field}' must be at most {maximum}.")
    return num


def _validate_str(value, *, min_len: int = 0, max_len: int = 20_000, field: str) -> str:
    if not isinstance(value, str):
        raise McpToolError(f"Field '{field}' must be a string.")
    if len(value) < min_len:
        raise McpToolError(f"Field '{field}' must be at least {min_len} characters.")
    if len(value) > max_len:
        raise McpToolError(f"Field '{field}' must be at most {max_len} characters.")
    return value


def validate_tool_arguments(tool_name: str, arguments) -> dict:
    """Validate tool arguments strictly against TOOL_BY_NAME schema rules before running anything."""
    schema = TOOL_BY_NAME.get(tool_name)
    if schema is None:
        raise McpToolError(f"Unknown tool '{tool_name}'.")
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        raise McpToolError("Tool arguments must be a JSON object.")
    input_schema = schema["inputSchema"]
    props: dict = input_schema.get("properties", {})
    required: list[str] = input_schema.get("required", [])
    unknown = set(arguments) - set(props)
    if unknown:
        raise McpToolError(f"Unknown argument(s): {', '.join(sorted(unknown))}.")
    for req in required:
        if req not in arguments:
            raise McpToolError(f"Missing required argument '{req}'.")
    cleaned: dict = {}
    for key, value in arguments.items():
        spec = props[key]
        kind = spec["type"]
        kinds = kind if isinstance(kind, list) else [kind]
        if value is None and "null" in kinds:
            cleaned[key] = None
            continue
        kind = next((candidate for candidate in kinds if candidate != "null"), kinds[0])
        if kind == "array":
            if not isinstance(value, list):
                raise McpToolError(f"Field '{key}' must be an array.")
            if len(value) < spec.get("minItems", 0) or len(value) > spec.get("maxItems", 100):
                raise McpToolError(f"Field '{key}' has an invalid number of items.")
            item_spec = spec.get("items", {})
            item_type = item_spec.get("type")
            if item_type == "integer":
                value = [_validate_int(item, minimum=item_spec.get("minimum"), field=key) for item in value]
            if spec.get("uniqueItems") and len(set(value)) != len(value):
                raise McpToolError(f"Field '{key}' must not contain duplicates.")
            cleaned[key] = value
            continue
        if kind == "integer":
            cleaned[key] = _validate_int(
                value, minimum=spec.get("minimum"), maximum=spec.get("maximum"), field=key
            )
        elif kind == "number":
            cleaned[key] = _validate_number(
                value, minimum=spec.get("minimum"), maximum=spec.get("maximum"), field=key
            )
        elif kind == "boolean":
            if not isinstance(value, bool):
                raise McpToolError(f"Field '{key}' must be a boolean.")
            cleaned[key] = value
        elif kind == "string":
            cleaned[key] = _validate_str(
                value, min_len=spec.get("minLength", 0), max_len=spec.get("maxLength", 20_000), field=key
            )
            if "enum" in spec and cleaned[key] not in spec["enum"]:
                raise McpToolError(f"Field '{key}' must be one of: {', '.join(spec['enum'])}.")
    return cleaned


async def _owned_agent(runtime, db, agent_id: int):
    agent = await agent_store.get_agent(db, agent_id)
    if agent is None or agent.owner_id != runtime.owner_id or agent.archived_at is not None:
        raise McpToolError("Agent not found.")
    return agent


async def handle_get_agent_profile(runtime, principal, args):
    async with runtime.session() as db:
        agent = await _owned_agent(runtime, db, args["agent_id"])
        name, _ = agent_memory.redact_secrets(agent.name or "")
        title, _ = agent_memory.redact_secrets(agent.title or "")
        description, _ = agent_memory.redact_secrets(agent.description or "")
    return {"id": agent.id, "name": name, "title": title, "description": description,
            "provider": agent.provider, "model": agent.model, "effort": agent.effort,
            "approval_mode": agent.approval_mode, "has_instructions": bool(agent.instructions)}


async def handle_create_agent(runtime, principal, args):
    provider = args.get("provider", "claude")
    model = args.get("model")
    try:
        runtime.engines.check_model(provider, model)
        async with runtime.session() as db:
            agent = await agent_store.create_agent(
                db, owner_id=runtime.owner_id, name=args["name"], title=args.get("title"),
                description=args.get("description"), instructions=args["instructions"],
                provider=provider, model=model, approval_mode="ask", workspace_path=None,
            )
    except (UnknownProvider, EngineModelInvalid, UnknownEngine, InvalidModel, ValueError, agent_store.AgentNameTaken) as exc:
        raise McpToolError(str(exc)) from None
    clean_name, _ = agent_memory.redact_secrets(agent.name or "")
    return {"id": agent.id, "name": clean_name, "provider": agent.provider, "model": agent.model}


async def handle_update_agent_profile(runtime, principal, args):
    values = {key: args[key] for key in ("name", "title", "description", "instructions") if key in args}
    if not values:
        raise McpToolError("Provide at least one profile field to update.")
    try:
        async with runtime.session() as db:
            await _owned_agent(runtime, db, args["agent_id"])
            agent = await agent_store.update_agent(db, args["agent_id"], **values)
    except (ValueError, agent_store.AgentNotFound, agent_store.AgentNameTaken) as exc:
        raise McpToolError(str(exc)) from None
    clean = lambda value: agent_memory.redact_secrets(value or "")[0]
    return {"id": agent.id, "name": clean(agent.name), "title": clean(agent.title), "description": clean(agent.description)}


async def handle_set_agent_model(runtime, principal, args):
    provider, model = args["provider"], args.get("model")
    try:
        runtime.engines.check_model(provider, model)
        async with runtime.session() as db:
            current = await _owned_agent(runtime, db, args["agent_id"])
        current_values = {"provider": provider, "model": model}
        if "effort" in args:
            current_values["effort"] = args["effort"]
        elif provider != current.provider or model != current.model:
            current_values["effort"] = None
        if provider != current.provider:
            attached_computer = await runtime.computers.for_agent(current.id)
            if attached_computer is not None and not runtime.engines.capabilities(provider).computers:
                raise McpToolError("This agent has a computer; the selected engine cannot run its tools. Remove the computer first.")
            async with runtime.session() as db:
                team = await team_for(db, current.owner_id)
            if team is not None and team.lead_agent_id == current.id and not runtime.engines.capabilities(provider).mcp:
                raise McpToolError("A lead agent needs an engine with team tools.")
        async with runtime.session() as db:
            await _owned_agent(runtime, db, args["agent_id"])
            agent = await agent_store.update_agent(db, args["agent_id"], **current_values)
    except (UnknownProvider, EngineModelInvalid, UnknownEngine, InvalidModel, ValueError, agent_store.AgentNotFound) as exc:
        raise McpToolError(str(exc)) from None
    return {"id": agent.id, "provider": agent.provider, "model": agent.model, "effort": agent.effort}


async def handle_switch_task(runtime, principal, args):
    async with runtime.session() as db:
        agent = await _owned_agent(runtime, db, args["agent_id"])
        thread = await _owned_thread(db, runtime.owner_id, args["thread_id"])
        if thread.agent_id != agent.id or thread.kind != "chat" or thread.archived_at is not None:
            raise McpToolError("Conversation not found for this agent.")
        try:
            await agent_store.update_agent(db, agent.id, main_thread_id=thread.id)
        except (agent_store.AgentNotFound, ValueError) as exc:
            raise McpToolError(str(exc)) from None
    title, _ = agent_memory.redact_secrets(thread.title or "")
    return {"agent_id": agent.id, "selected_thread_id": thread.id, "title": title}


async def handle_set_thread_model(runtime, principal, args):
    async with runtime.session() as db:
        current = await _owned_thread(db, runtime.owner_id, args["thread_id"])
        turns = await thread_store.list_turns(db, current.id)
        if any(turn.status == "running" for turn in turns):
            raise McpToolError("Wait for the current reply to finish before changing this conversation's engine or model.")
    provider = args.get("provider", current.provider)
    model = args.get("model", current.model)
    if provider != current.provider and "model" not in args:
        model = None
    effort = args.get("effort", current.effort)
    if (provider != current.provider or model != current.model) and "effort" not in args:
        effort = None
    try:
        runtime.check_engine_model(provider, model)
        async with runtime.session() as db:
            if provider != current.provider:
                adapter = runtime.adapters.get(provider)
                if adapter is None:
                    raise UnknownProvider(provider)
                thread = await thread_store.set_engine(db, current.id, provider, model, effort, adapter)
            else:
                thread = await thread_store.set_model(db, current.id, model, effort=effort)
    except UnknownProvider:
        raise McpToolError(f"Unknown engine: {provider}.") from None
    except EngineModelInvalid as exc:
        raise McpToolError(str(exc)) from None
    except thread_store.ThreadBusy:
        raise McpToolError("Wait for the current reply to finish before changing this conversation's engine.") from None
    runtime.hub.notify(thread.id)
    return {"thread_id": thread.id, "provider": thread.provider, "model": thread.model, "effort": thread.effort}


async def handle_edit_user_message(runtime, principal, args):
    thread_id, turn_id, text = args["thread_id"], args["turn_id"], args["text"]
    if not text.strip():
        raise McpToolError("Replacement text cannot be blank.")
    async with runtime.session() as db:
        await _owned_thread(db, runtime.owner_id, thread_id)
        turns = await thread_store.list_turns(db, thread_id)
        if any(turn.status == "running" for turn in turns):
            raise McpToolError("Wait for the current reply to finish before revising a past turn.")
        target = await thread_store.get_turn(db, turn_id)
        if target is None or target.thread_id != thread_id or not target.prompt_text.strip():
            raise McpToolError("The selected user turn was not found in this conversation.")
    cap_key = f"session:{principal.session_id}" if principal and principal.session_id else f"owner:{runtime.owner_id}"
    cap_hit = tracker.try_consume_turn(cap_key)
    if cap_hit is not None:
        raise McpToolError(f"Daily MCP turn cap reached ({cap_hit} turns per UTC day). Try again tomorrow.")
    from app.services import thread_branch

    try:
        branch = await thread_branch.branch_thread(runtime, thread_id, turn_id)
    except thread_branch.BranchError as exc:
        raise McpToolError(str(exc)) from None
    except thread_store.ThreadNotFound:
        raise McpToolError("Thread not found.") from None
    try:
        turn = await runtime.send_turn(
            branch.id, text, configuration_allowed=False, setup_allowed=False,
            person_id=principal.person_id if principal else None,
            person_label=principal.label if principal and principal.person_id is not None else None,
            person_is_owner=(principal is None or principal.person_id is None or principal.role == "owner"),
        )
    except (ProviderUnavailable, UnknownProvider, SessionBroken, thread_store.ThreadBusy) as exc:
        async with runtime.session() as db:
            await thread_store.delete_thread(db, branch.id)
        runtime.hub.close(branch.id)
        raise McpToolError(str(exc)) from None
    return {"thread_id": branch.id, "branched_from_thread_id": thread_id, "turn_id": turn.id}


async def handle_list_engines(runtime, principal, args):
    rows = await runtime.engines.describe()
    result = []
    for item in rows if isinstance(rows, list) else []:
        if not isinstance(item, dict):
            continue
        clean = lambda value: agent_memory.redact_secrets(value or "")[0]
        result.append({"id": clean(item.get("id")), "label": clean(item.get("label")), "available": bool(item.get("available")),
                       "models": [{"id": clean(m.get("id")), "label": clean(m.get("label"))} for m in item.get("models", []) if isinstance(m, dict)]})
    return {"engines": result}


async def handle_list_rooms(runtime, principal, args):
    rooms = await runtime.rooms.list()
    return {"rooms": [{"id": r["id"], "name": r["name"], "bulletin": agent_memory.redact_secrets(r["bulletin"] or "")[0],
                       "default_responder_kind": r["default_responder_kind"], "default_responder_agent_id": r["default_responder_agent_id"],
                       "last_seq": r["last_seq"], "members": [{"agent_id": m["agent_id"], "name": agent_memory.redact_secrets(m["name"])[0], "held": m["held"]} for m in r["members"]]} for r in rooms]}


async def handle_read_room(runtime, principal, args):
    async with runtime.session() as db:
        try:
            room = await runtime.rooms.get(db, args["room_id"])
        except TeamError as exc:
            raise McpToolError(str(exc)) from None
        events = await thread_store.list_events(db, room.thread_id, after=args.get("after_seq", 0), limit=args.get("limit", 50) + 1)
    projected, next_after, has_more = _collect_bounded_events(events, args.get("after_seq", 0), args.get("limit", 50))
    return {"room_id": args["room_id"], "events": projected, "next_after": next_after, "has_more": has_more}


async def handle_wait_for_room(runtime, principal, args):
    room_id, after = args["room_id"], args.get("after_seq", 0)
    timeout_s = float(args.get("timeout_s", DEFAULT_WAIT_SECONDS))
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    session_id = principal.session_id if principal else None
    person_id = principal.person_id if principal else None
    if not await _session_active(runtime, session_id, person_id):
        raise AuthRevokedError("Session revoked or expired.")
    try:
        detail = await runtime.rooms.detail(room_id)
    except TeamError as exc:
        raise McpToolError(str(exc)) from None
    subscription = runtime.hub.subscribe(detail["thread_id"])
    try:
        while True:
            subscription.wake.clear()
            try:
                detail = await runtime.rooms.detail(room_id)
            except TeamError as exc:
                raise McpToolError(str(exc)) from None
            async with runtime.session() as db:
                events = await thread_store.list_events(db, detail["thread_id"], after=after, limit=101)
            projected, next_after, has_more = _collect_bounded_events(events, after, 100)
            dispatches = detail["dispatches"]
            pending = any(item["status"] in ("queued", "running") for item in dispatches)
            if not pending:
                failed = any(item["status"] == "failed" for item in dispatches)
                return {
                    "room_id": room_id,
                    "status": "failed" if failed else "settled",
                    "dispatches": [{**{key: item.get(key) for key in ("id", "agent_id", "status", "error_code")},
                                    "reason": agent_memory.redact_secrets(item.get("reason") or "")[0]} for item in dispatches],
                    "events": projected,
                    "next_after": next_after,
                    "has_more": has_more,
                }
            remaining = deadline - loop.time()
            if remaining <= 0 or shutdown.stopping():
                return {
                    "room_id": room_id,
                    "status": "timed-out",
                    "dispatches": [{**{key: item.get(key) for key in ("id", "agent_id", "status", "error_code")},
                                    "reason": agent_memory.redact_secrets(item.get("reason") or "")[0]} for item in dispatches],
                    "events": projected,
                    "next_after": next_after,
                    "has_more": has_more,
                }
            await subscription.wait(min(remaining, WAIT_RECHECK_SECONDS))
            if subscription.closed:
                raise McpToolError("Room no longer exists.")
            if not await _session_active(runtime, session_id, person_id):
                raise AuthRevokedError("Device was revoked or expired.")
    finally:
        runtime.hub.unsubscribe(subscription)


async def handle_create_room(runtime, principal, args):
    try:
        room = await runtime.rooms.create(args)
    except TeamError as exc:
        raise McpToolError(str(exc)) from None
    return {"id": room["id"], "name": room["name"], "member_ids": [m["agent_id"] for m in room["members"]]}


async def handle_update_room(runtime, principal, args):
    data = {key: args[key] for key in ("name", "bulletin", "member_ids", "expected_member_ids", "default_responder_kind", "default_responder_agent_id") if key in args}
    try:
        room = await runtime.rooms.update(args["room_id"], data)
    except TeamError as exc:
        raise McpToolError(str(exc)) from None
    return {"id": room["id"], "name": room["name"], "member_ids": [m["agent_id"] for m in room["members"]]}


async def handle_post_room_message(runtime, principal, args):
    try:
        async with runtime.session() as db:
            await runtime.rooms.get(db, args["room_id"])
    except TeamError as exc:
        raise McpToolError(str(exc)) from None
    cap_key = f"session:{principal.session_id}" if principal and principal.session_id else f"owner:{runtime.owner_id}"
    cap_hit = tracker.try_consume_turn(cap_key)
    if cap_hit is not None:
        raise McpToolError(f"Daily MCP turn cap reached ({cap_hit} turns per UTC day). Try again tomorrow.")
    try:
        seq = await runtime.rooms.post(args["room_id"], args["message"], author={"kind": "person", "label": "External MCP client"}, source={"origin": "outside"})
        await runtime.rooms.tick()
    except TeamError as exc:
        raise McpToolError(str(exc)) from None
    return {"room_id": args["room_id"], "event_seq": seq}


async def handle_rename_thread(runtime, principal, args):
    async with runtime.session() as db:
        thread = await _owned_thread(db, runtime.owner_id, args["thread_id"])
        await thread_store.rename_thread(db, thread.id, args["title"])
    title, _ = agent_memory.redact_secrets(args["title"])
    return {"thread_id": thread.id, "title": title}


async def _owned_thread(db: AsyncSession, owner_id: str, thread_id: int):
    thread = await thread_store.get_thread(db, thread_id)
    if thread is None or thread.owner_id != owner_id or thread.kind not in ("chat", "team_notices"):
        raise McpToolError("Thread not found.")
    return thread


async def _session_active(runtime, session_id: int | None, person_id: int | None) -> bool:
    if session_id is None:
        return True
    try:
        async with runtime.session() as db:
            record = await db.get(AuthSession, session_id)
            if record is None or record.revoked_at is not None or record.expires_at <= datetime.now(UTC):
                return False
            if person_id is not None:
                from app.auth import people

                return await people.get_active_person(db, person_id) is not None
            return True
    except Exception:
        return True


def _collect_bounded_events(events, after: int, limit: int) -> tuple[list[dict], int, bool]:
    has_more = len(events) > limit
    candidates = events[:limit]
    projected: list[dict] = []
    text_chars = 0
    cursor = after
    for idx, ev in enumerate(candidates):
        item = project_event(ev)
        text_chars += event_text_length(item)
        if text_chars > THREAD_TEXT_MAX_CHARS and idx > 0:
            has_more = True
            break
        projected.append(item)
        cursor = item["seq"]
    return projected, cursor, has_more


async def handle_list_agents(runtime, principal, args: dict) -> dict:
    limit = args.get("limit", 50)
    async with runtime.session() as db:
        agents = await agent_store.list_agents(db, runtime.owner_id, include_archived=False)
        selected_ids = [agent.main_thread_id for agent in agents[:limit] if agent.main_thread_id is not None]
        status_map = await thread_store.thread_live_status_map(db, runtime.owner_id, selected_ids) if selected_ids else {}
    items = []
    for agent in agents[:limit]:
        name, _ = agent_memory.redact_secrets(agent.name or "")
        role, _ = agent_memory.redact_secrets(agent.title or "")
        items.append(
            {
                "id": agent.id,
                "name": name,
                "role": role,
                "engine": agent.provider,
                "model": agent.model,
                "selected_thread_id": agent.main_thread_id,
                "selected_thread_is_working": bool(status_map.get(agent.main_thread_id, {}).get("is_working", False)),
                "selected_thread_is_waiting": bool(status_map.get(agent.main_thread_id, {}).get("is_waiting", False)),
            }
        )
    return {"agents": items, "has_more": len(agents) > limit}


async def handle_list_threads(runtime, principal, args: dict) -> dict:
    limit = args.get("limit", 50)
    agent_id = args.get("agent_id")
    include_archived = bool(args.get("include_archived", False))
    async with runtime.session() as db:
        rows = await thread_store.list_threads(
            db, runtime.owner_id, include_archived=include_archived, limit=limit * 2 if agent_id else limit + 1, kind="chat"
        )
        if agent_id is not None:
            rows = [r for r in rows if r.agent_id == agent_id]
        has_more = len(rows) > limit
        rows = rows[:limit]
        status_map = await thread_store.thread_live_status_map(db, runtime.owner_id, [r.id for r in rows])
    items = []
    for row in rows:
        st = status_map.get(row.id, {})
        title, _ = agent_memory.redact_secrets(row.title or "")
        items.append(
            {
                "id": row.id,
                "title": title,
                "agent_id": row.agent_id,
                "archived": row.archived_at is not None,
                "updated_at": row.updated_at.isoformat() if row.updated_at else None,
                "is_working": bool(st.get("is_working", False)),
                "is_waiting_for_person": bool(st.get("is_waiting", False)),
                "waiting_kind": st.get("waiting_kind"),
            }
        )
    return {"threads": items, "has_more": has_more}


async def handle_read_thread(runtime, principal, args: dict) -> dict:
    thread_id = args["thread_id"]
    after = args.get("after", 0)
    limit = args.get("limit", 50)
    async with runtime.session() as db:
        await _owned_thread(db, runtime.owner_id, thread_id)
        events = await thread_store.list_events(db, thread_id, after=after, limit=limit + 1)
    projected, next_after, has_more = _collect_bounded_events(events, after, limit)
    return {
        "thread_id": thread_id,
        "events": projected,
        "next_after": next_after,
        "has_more": has_more,
    }


async def handle_search(runtime, principal, args: dict) -> dict:
    query = args["query"].strip()
    if len(query) < conversation_search.MIN_QUERY_CHARS:
        raise McpToolError(f"Query must contain at least {conversation_search.MIN_QUERY_CHARS} non-space characters.")
    agent_id = args.get("agent_id")
    limit = args.get("limit", 20)
    async with runtime.session() as db:
        hits, has_more = await conversation_search.search_page(
            db, runtime.owner_id, query, agent_id=agent_id, limit=limit
        )
    out = []
    for hit in hits:
        title, _ = agent_memory.redact_secrets(hit.thread_title or "")
        snippet, _ = agent_memory.redact_secrets(hit.snippet or "")
        out.append(
            {
                "thread_id": hit.thread_id,
                "thread_title": title or None,
                "agent_id": hit.agent_id,
                "kind": hit.kind,
                "seq": hit.seq,
                "turn_id": hit.turn_id,
                "at": hit.at.isoformat() if hit.at else None,
                "snippet": snippet,
            }
        )
    return {"query": query, "hits": out, "has_more": has_more}


async def handle_get_status(runtime, principal, args: dict) -> dict:
    scopes = principal.scopes if principal else ()
    return {
        "server": "Suparagent",
        "version": version_service.get_current_version(),
        "access_level": access.token_access_level(scopes),
        "capabilities": {"mcp": "mcp-v1"},
    }


async def handle_create_thread(runtime, principal, args: dict) -> dict:
    agent_id = args["agent_id"]
    title = args.get("title")
    async with runtime.session() as db:
        agent = await agent_store.get_agent(db, agent_id)
        if agent is None or agent.owner_id != runtime.owner_id:
            raise McpToolError("Agent not found.")
    try:
        thread = await runtime.create_thread(agent_id=agent_id, title=title)
    except UnknownAgent:
        raise McpToolError("Agent not found.") from None
    except AgentArchived:
        raise McpToolError("This agent is archived; unarchive it first.") from None
    except (UnknownProvider, EngineModelInvalid, ValueError, OSError) as exc:
        raise McpToolError(str(exc)) from None
    if args.get("select", True):
        async with runtime.session() as db:
            agent = await _owned_agent(runtime, db, agent_id)
            try:
                await agent_store.update_agent(db, agent.id, main_thread_id=thread.id)
            except (agent_store.AgentNotFound, ValueError) as exc:
                raise McpToolError(str(exc)) from None
    return {
        "thread_id": thread.id,
        "agent_id": thread.agent_id,
        "title": thread.title,
        "engine": thread.provider,
        "model": thread.model,
    }


async def handle_send_message(runtime, principal, args: dict) -> dict:
    thread_id = args["thread_id"]
    message = args["message"]
    wait_seconds = float(args.get("wait_seconds", 0))
    if not message.strip():
        raise McpToolError("Message text cannot be blank.")
    async with runtime.session() as db:
        await _owned_thread(db, runtime.owner_id, thread_id)
        turns = await thread_store.list_turns(db, thread_id)
        all_events = await thread_store.list_events(db, thread_id, after=0, limit=1000)
        cursor = all_events[-1].seq if all_events else 0
        if any(t.status == "running" for t in turns):
            raise McpToolError("A turn is already running in this thread.")

    cap_key = f"session:{principal.session_id}" if principal and principal.session_id else f"owner:{runtime.owner_id}"
    cap_hit = tracker.try_consume_turn(cap_key)
    if cap_hit is not None:
        raise McpToolError(f"Daily MCP turn cap reached ({cap_hit} turns per UTC day). Try again tomorrow.")

    try:
        turn = await runtime.send_turn(
            thread_id,
            message,
            configuration_allowed=False,
            setup_allowed=False,
            person_id=principal.person_id if principal else None,
            person_label=principal.label if principal and principal.person_id is not None else None,
            person_is_owner=(principal is None or principal.person_id is None or principal.role == "owner"),
        )
    except thread_store.ThreadNotFound:
        raise McpToolError("Thread not found.") from None
    except thread_store.ThreadBusy:
        raise McpToolError("A turn is already running in this thread.") from None
    except (ProviderUnavailable, UnknownProvider, SessionBroken) as exc:
        raise McpToolError(str(exc)) from None

    base = {"thread_id": thread_id, "turn_id": turn.id}
    if wait_seconds > 0:
        waited = await handle_wait_for_thread(
            runtime,
            principal,
            {"thread_id": thread_id, "after_event": cursor, "timeout_s": min(MAX_WAIT_SECONDS, max(1.0, wait_seconds))},
        )
        base.update(waited)
    return base


async def _inspect_thread_wait_state(runtime, thread_id: int, after_event: int) -> tuple[str | None, dict | None, list[dict], int, bool]:
    async with runtime.session() as db:
        await _owned_thread(db, runtime.owner_id, thread_id)
        events = await thread_store.list_events(db, thread_id, after=after_event, limit=101)
        pending = await thread_store.list_approvals(db, thread_id, status="pending")
        turns = await thread_store.list_turns(db, thread_id)
        status_map = await thread_store.thread_live_status_map(db, runtime.owner_id, [thread_id])
    projected, next_after, has_more = _collect_bounded_events(events, after_event, 100)
    st = status_map.get(thread_id, {})
    if pending:
        # Never expose approval inputs/secrets over MCP.
        kinds = [{"kind": a.kind, "tool": a.tool} for a in pending]
        return "needs-person", {"waiting_kind": "approval", "pending": kinds}, projected, next_after, has_more
    if st.get("is_waiting"):
        return "needs-person", {"waiting_kind": st.get("waiting_kind") or "question"}, projected, next_after, has_more
    running = any(t.status == "running" for t in turns)
    if running:
        return None, None, projected, next_after, has_more
    if turns:
        last_status = turns[-1].status
        if last_status == "failed":
            return "failed", None, projected, next_after, has_more
    return "settled", None, projected, next_after, has_more


async def handle_wait_for_thread(runtime, principal, args: dict) -> dict:
    thread_id = args["thread_id"]
    after_event = args.get("after_event", 0)
    timeout_s = float(args.get("timeout_s", DEFAULT_WAIT_SECONDS))
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    session_id = principal.session_id if principal else None
    person_id = principal.person_id if principal else None

    if not await _session_active(runtime, session_id, person_id):
        raise AuthRevokedError("Session revoked or expired.")

    subscription = runtime.hub.subscribe(thread_id)
    try:
        with live.watch(session_id) if session_id is not None else contextlib.nullcontext() as stop_evt:
            while True:
                subscription.wake.clear()
                state, extra, events, next_after, has_more = await _inspect_thread_wait_state(
                    runtime, thread_id, after_event
                )
                if state is not None:
                    result = {
                        "thread_id": thread_id,
                        "status": state,
                        "events": events,
                        "next_after": next_after,
                        "has_more": has_more,
                    }
                    if extra:
                        result.update(extra)
                    return result

                remaining = deadline - loop.time()
                if remaining <= 0 or shutdown.stopping():
                    return {
                        "thread_id": thread_id,
                        "status": "timed-out",
                        "events": events,
                        "next_after": next_after,
                        "has_more": has_more,
                        "note": "Turn is still running; call wait_for_thread with next_after to continue.",
                    }

                wait_slice = min(remaining, WAIT_RECHECK_SECONDS)
                if stop_evt is not None:
                    sig_task = asyncio.create_task(subscription.wait(wait_slice))
                    stop_task = asyncio.create_task(stop_evt.wait())
                    done, pending_tasks = await asyncio.wait(
                        {sig_task, stop_task},
                        timeout=wait_slice,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for t in pending_tasks:
                        t.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await asyncio.gather(*pending_tasks, return_exceptions=True)
                    if stop_evt.is_set():
                        raise AuthRevokedError("Device was revoked.")
                else:
                    await subscription.wait(wait_slice)

                if subscription.closed:
                    raise McpToolError("Thread no longer exists.")
                if not await _session_active(runtime, session_id, person_id):
                    raise AuthRevokedError("Device was revoked or expired.")
    finally:
        runtime.hub.unsubscribe(subscription)


async def handle_stop_thread(runtime, principal, args: dict) -> dict:
    thread_id = args["thread_id"]
    async with runtime.session() as db:
        await _owned_thread(db, runtime.owner_id, thread_id)
    try:
        turn_id = await runtime.stop_turn(thread_id)
    except NoRunningTurn:
        raise McpToolError("Nothing is currently running in this thread.") from None
    except TurnNotHere:
        raise McpToolError("This turn is running in another process and cannot be stopped here.") from None
    return {"thread_id": thread_id, "stopped_turn_id": turn_id}


HANDLERS = {
    "list_agents": handle_list_agents,
    "get_agent_profile": handle_get_agent_profile,
    "create_agent": handle_create_agent,
    "update_agent_profile": handle_update_agent_profile,
    "set_agent_model": handle_set_agent_model,
    "switch_task": handle_switch_task,
    "set_thread_model": handle_set_thread_model,
    "edit_user_message": handle_edit_user_message,
    "list_engines": handle_list_engines,
    "list_rooms": handle_list_rooms,
    "read_room": handle_read_room,
    "wait_for_room": handle_wait_for_room,
    "create_room": handle_create_room,
    "update_room": handle_update_room,
    "post_room_message": handle_post_room_message,
    "list_threads": handle_list_threads,
    "read_thread": handle_read_thread,
    "search": handle_search,
    "get_status": handle_get_status,
    "create_thread": handle_create_thread,
    "send_message": handle_send_message,
    "wait_for_thread": handle_wait_for_thread,
    "stop_thread": handle_stop_thread,
    "rename_thread": handle_rename_thread,
}


async def dispatch(runtime, principal, tool_name: str, raw_args) -> dict:
    """Validate arguments and execute the corresponding handler."""
    handler = HANDLERS.get(tool_name)
    if handler is None:
        raise McpToolError(f"Unknown tool '{tool_name}'.")
    args = validate_tool_arguments(tool_name, raw_args)
    return await handler(runtime, principal, args)
