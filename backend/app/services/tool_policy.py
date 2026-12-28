"""Every automatic tool decision passes through the durable approval gate."""
from pathlib import Path

from app.computers import policy as computers
from app import composio_generic
from app.services import composio_policy, safety_floor, tool_scope as tool_scope_svc
from app.team import policy as teams

FILE_WRITE_TOOLS = frozenset({"Write", "Edit", "MultiEdit", "NotebookEdit"})
FILE_READ_TOOLS = frozenset({"Read", "Glob", "Grep", "LS", "View", "acp:read"})
WEB_SEARCH_TOOLS = frozenset({"WebSearch", "web_search", "google_web_search", "search_web", "acp:search"})
AUTO_WEB_SEARCH_MODES = frozenset({"accept_edits", "approve_for_me", "full_access"})
_READ_PATH_KEYS = ("file_path", "path", "file", "target_file", "directory")


def qualify_tool_name(tool: str, arguments: object = None) -> str:
    """Normalize a tool invocation into `native:<tool>` or `mcp:<app>:<tool>` for scope matching."""
    if tool.startswith(composio_policy.PREFIX):
        name = tool.removeprefix(composio_policy.PREFIX)
        if name == composio_generic.RUN and isinstance(arguments, dict):
            app = arguments.get("app")
            action = arguments.get("action")
            if isinstance(app, str) and app and isinstance(action, str) and action:
                return f"mcp:{app}:{action}"
        from app import composio_tools
        found = composio_tools.BY_NAME.get(name)
        app_name = found.app if found is not None else "composio"
        return f"mcp:{app_name}:{name}"
    if tool.startswith("mcp__"):
        rest = tool.removeprefix("mcp__")
        if "__" in rest:
            server, name = rest.split("__", 1)
            return f"mcp:{server}:{name}"
        return f"mcp:other:{rest}"
    return f"native:{tool}"


def _group_disabled(tools_off: list[str] | tuple[str, ...] | None, tool: str) -> bool:
    if not tools_off:
        return False
    lower = tool.lower()
    if "computers" in tools_off and (tool.startswith("mcp__computer__") or tool in computers.SCREEN_INPUT or tool in computers.SCREEN_READ):
        return True
    if "memory_tools" in tools_off and tool.startswith("mcp__memory__"):
        return True
    if "data_tools" in tools_off and tool.startswith("mcp__data__"):
        return True
    if "images" in tools_off and ("image" in lower and ("gen" in lower or "edit" in lower or "draw" in lower)):
        return True
    if "speech" in tools_off and ("speech" in lower or "tts" in lower or "audio" in lower):
        return True
    return False


def _inside(path, workspace):
    try:
        Path(path).resolve().relative_to(Path(workspace).resolve())
    except (ValueError, OSError):
        return False
    return True


def _read_target_paths(arguments: object) -> list[str]:
    if not isinstance(arguments, dict):
        return []
    targets: list[str] = []
    locations = arguments.get("locations")
    if isinstance(locations, list):
        for loc in locations:
            if isinstance(loc, str) and loc.strip():
                targets.append(loc)
    for key in _READ_PATH_KEYS:
        val = arguments.get(key)
        if isinstance(val, str) and val.strip():
            targets.append(val)
    return targets


def _own_read_roots(run) -> list[Path]:
    roots: list[Path] = []
    ctx = getattr(run, "ctx", None)
    workspace = getattr(ctx, "workspace", None) if ctx is not None else None
    if isinstance(workspace, (str, Path)) and str(workspace).strip():
        roots.append(Path(workspace))
    agent_id = getattr(run, "agent_id", None)
    if agent_id is None and ctx is not None:
        agent_id = getattr(ctx, "agent_id", None)
    if agent_id is not None:
        from app.services import agent_memory
        roots.append(agent_memory.agent_home(int(agent_id)))
    return roots


def _within_root(target: str, root: Path) -> bool:
    raw = target.strip()
    if not raw:
        return False
    candidate = Path(raw)
    if not candidate.is_absolute():
        candidate = root / candidate
    try:
        candidate.resolve().relative_to(root.resolve())
    except (ValueError, OSError):
        return False
    return True


def _is_own_file_read(run, arguments: object) -> bool:
    targets = _read_target_paths(arguments)
    if not targets:
        return False
    roots = _own_read_roots(run)
    if not roots:
        return False
    return all(any(_within_root(target, root) for root in roots) for target in targets)


def _full_access(tool, run, arguments):
    """Full access: the engine's own commands and workspace edits run without a card.

    The decision stays here, not in the CLI, so the approval log records it and the safety
    floor still applies. A command on the floor or one that cannot be read, and a write outside
    the agent's workspace, still wait for a person (or are refused when nobody can answer).
    Connected apps, marketplace tools, screen input and team tools never reach this function.
    """
    if not isinstance(arguments, dict):
        return None
    if tool == "Bash":
        command = arguments.get("command")
        return ("allowed", "full_access") if isinstance(command, str) and safety_floor.clears_floor(command) else None
    if tool == "apply_patch":
        changes, workspace = arguments.get("changes"), getattr(run.ctx, "workspace", None)
        paths = [c.get("path") for c in changes if isinstance(c, dict)] if isinstance(changes, list) else []
        if not paths or workspace is None or arguments.get("grant_root") or not all(isinstance(p, str) and _inside(p, workspace) for p in paths):
            return None
        return "allowed", "full_access"
    if tool in FILE_WRITE_TOOLS:
        target, workspace = arguments.get("file_path") or arguments.get("notebook_path"), getattr(run.ctx, "workspace", None)
        if not isinstance(target, str) or workspace is None:
            return None
        return ("allowed", "full_access") if _inside(target, workspace) else None
    return None


def workspace_edit(tool, run, arguments) -> bool:
    """Whether this is a file write that stays inside the agent's workspace."""
    return (tool == "apply_patch" or tool in FILE_WRITE_TOOLS) and _full_access(tool, run, arguments) is not None


AUTO_DRAFT_TOOLS = ('mcp__memory__support_ticket_draft_reply', 'mcp__memory__support_ticket_read_thread', 'mcp__memory__support_tickets_list',
                    'mcp__memory__knowledge_list', 'mcp__memory__knowledge_read')


def automatic(tool, mode, run, arguments):
    if getattr(run.ctx, "media_review_only", False):
        return "denied", "media_review_only"
    if getattr(run.ctx, "draft_only", False) and not tool.startswith(composio_policy.PREFIX):
        return "denied", "draft_only_run"
    if _group_disabled(getattr(run, "tools_off", None), tool):
        return "denied", "tool_group_disabled"
    scope = getattr(run, "tool_scope", None)
    if scope is not None and not tool_scope_svc.tool_allowed(scope, qualify_tool_name(tool, arguments)):
        return "denied", "tool_scope_denied"
    if getattr(run, 'auto_draft', None) is not None and tool not in AUTO_DRAFT_TOOLS:
        # The automatic draft run (support_autodraft.py) may only read, list, look in the knowledge base and save drafts.
        return 'denied', 'auto_draft_scope'
    if getattr(run, 'suggest_run', None) is not None:
        # The suggested-reply run (support_suggestions.py) may only read the thread, list, look in the knowledge base, store a suggestion and read files of
        # the owner's chosen reference repositories; never the drafts, the settings or anything else.
        from app.services import reference_guard
        if reference_guard.suggest_refusal(tool, arguments, run.agent_id) is not None:
            return 'denied', 'suggest_scope'
    if tool.startswith('mcp__pages__'):
        # Only renders a sandboxed page in the chat (pages_bridge.py); never in a draft-only run (refused above).
        return ('allowed', 'pages_show') if tool in ('mcp__pages__show_page', 'mcp__pages__update_page') else ('denied', 'unknown_pages_tool')
    if tool.startswith('mcp__checkback__'):
        # Saves, lists or cancels this conversation's own check-backs (checkback_bridge.py); never in a draft-only run.
        return (('allowed', 'checkback') if tool in ('mcp__checkback__check_back', 'mcp__checkback__list_check_backs', 'mcp__checkback__cancel_check_back')
                else ('denied', 'unknown_checkback_tool'))
    if tool.startswith('mcp__chrome__'):
        # Reaches the person's own Chrome tabs via ChromeHub (chrome_bridge.py); real approvals run in the extension.
        from app.services import chrome_bridge
        if getattr(run.ctx, 'chrome_launch', None) is None:
            return 'denied', 'chrome_not_offered'
        short = tool.removeprefix('mcp__chrome__')
        return ('allowed', 'chrome') if short in chrome_bridge.TOOLS else ('denied', 'unknown_chrome_tool')
    if tool.startswith('mcp__data__'):
        name = tool.removeprefix('mcp__data__')
        if name in ('data_describe', 'data_sql', 'data_show'):
            return ('allowed', 'data_workspace')
        if name == 'data_export':
            if mode in ('full_access', 'accept_edits', 'approve_for_me'):
                return ('allowed', 'data_export')
            return None
        if name == 'data_load':
            src = arguments.get('source') if isinstance(arguments, dict) else None
            is_remote = isinstance(src, str) and src.strip().lower().startswith(('http://', 'https://', 's3://', 'gs://', 'az://', 'azure://', 'r2://', 'hf://', 'postgres://', 'postgresql://', 'mysql://'))
            if not is_remote and isinstance(src, str) and _is_own_file_read(run, {'path': src}):
                return ('allowed', 'data_load_workspace')
            if mode == 'full_access':
                return ('allowed', 'data_load_full_access')
            return None
        return ('denied', 'unknown_data_tool')
    if tool.startswith('mcp__memory__'):
        # Read-only search of the agent's own history (memory_bridge.py).
        if tool in ('mcp__memory__support_ticket_classify', 'mcp__memory__support_ticket_close'):
            # Records in this app's own ticket list only, never Gmail (support_tickets.run_from_memory); a plan changes nothing.
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_ticket')
        if tool in ('mcp__memory__support_tickets_list', 'mcp__memory__support_ticket_read_thread',
                    'mcp__memory__support_reference_search', 'mcp__memory__support_reference_read'):
            # Reads only (the thread read goes through the same door as the Tickets screen: grant, share and account checked again).
            return ('allowed', 'support_ticket_read')
        if tool == 'mcp__memory__support_ticket_draft_reply':
            # A Gmail DRAFT (never sent), like gmail_create_draft_reply: the owner decides on a card each time, so no card means no draft
            # (an unattended sort run is denied at once; a saved rule never applies). A plan changes nothing.
            if mode == 'plan':
                return 'denied', 'plan_mode'
            if getattr(run, 'auto_draft', None) is not None:
                # The owner switched automatic drafts on: that is the approval (support_autodraft.py); the server still checks the ticket, the cap and the entry.
                return 'allowed', 'auto_draft_owner_switch'
            return ('allowed', 'outbound_policy_allow') if getattr(run, 'outbound_policy', 'ask') == 'allow' else None
        if tool == 'mcp__memory__support_ticket_suggest_reply':
            # Stores text in this app only (support_suggestions.py); never Gmail, so no card. A plan changes nothing.
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_suggest_reply')
        if tool == 'mcp__memory__request_sign_in':
            # Only shows a card asking the person to sign in themselves (sign_in_request.py). A plan asks for nothing.
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'sign_in_request')
        if tool == 'mcp__memory__support_request_setting':
            # Only shows a card; the owner's own click on it changes the setting (setting_request.py), so no approval card of its own. A plan changes nothing.
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_setting_request')
        if tool == 'mcp__memory__support_knowledge_save':
            # Saves nothing until the owner said yes in a later message (support_knowledge.py checks that on the server); readable by this agent only.
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_knowledge_save')
        if tool == 'mcp__memory__support_tickets_sync':
            # A read-only Gmail sync plus the local sort run; nothing is sent or changed in Gmail. A plan changes nothing.
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_ticket')
        if tool == 'mcp__memory__support_tickets_settings':
            # Local owner preferences (sync interval, automatic sorting); reading them needs no change, so a plan may read.
            return ('allowed', 'support_ticket_read') if not arguments else (('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_ticket'))
        if tool in ('mcp__memory__support_ticket_update', 'mcp__memory__support_ticket_undo'):
            # Local ticket records only, never Gmail; the server itself refuses bulk, ignore-sender and merge changes until the owner confirmed (support_ticket_tools.py).
            return ('denied', 'plan_mode') if mode == 'plan' else ('allowed', 'support_ticket')
        return ('allowed', 'memory_read') if tool in ('mcp__memory__session_search', 'mcp__memory__session_read', 'mcp__memory__knowledge_list', 'mcp__memory__knowledge_read', 'mcp__memory__suggest_profile_change', 'mcp__memory__suggest_lesson') else ('denied', 'unknown_memory_tool')
    if tool.startswith('mcp__team__'):
        if run.ctx.team is None and getattr(run.ctx, 'team_launch', None) is not None:
            solo = teams.TurnTeam(
                0,
                run.agent_id or 0,
                False,
                False,
                origin=getattr(run.ctx, 'routine_origin', 'person'),
                delegation_enabled=False,
                configuration_allowed=getattr(run.ctx, 'routine_config_allowed', True),
            )
            return teams.automatic(tool, mode, solo, arguments)
        return teams.automatic(tool, mode, run.ctx.team, arguments)
    if tool.startswith('mcp__community__'):
        # Marketplace tools have unknown effects. They are never automatically
        # allowed, and plan mode cannot execute them even if a card is answered.
        if tool.removeprefix('mcp__community__') not in getattr(run.ctx, 'community_tools', []):
            return 'denied', 'marketplace_tool_not_granted'
        if tool == 'mcp__community__custom_search':
            # Searches only the index of tools this agent was already granted; nothing leaves the backend.
            return 'allowed', 'community_search'
        bridge = getattr(run.ctx, 'community_bridge', None)
        if bridge is not None:
            # A call naming a mailbox or number the agent was not given never reaches an approval card.
            reason = bridge.argument_refusal(tool.removeprefix('mcp__community__'), arguments)
            if reason is not None:
                return 'denied', reason
        return ('denied', 'plan_mode') if mode == 'plan' else None
    if tool.startswith(composio_policy.PREFIX):
        # Connected apps (composio_bridge.py): decided here, never by a saved command rule.
        grants = getattr(run, "routine_grants", None)
        if grants is not None:
            name = tool.removeprefix(composio_policy.PREFIX)
            from app import composio_tools
            found = composio_tools.BY_NAME.get(name)
            if name not in grants or found is None:
                return "denied", "routine_action_not_granted"
            if found.kind == "write":
                if name not in composio_tools.ROUTINE_WRITE_TOOLS or not composio_tools.allows((run.ctx.composio_apps or {}).get(found.app), "write"):
                    return "denied", "routine_write_not_granted"
                if mode == "plan":
                    return "denied", "plan_mode"
                return "allowed", "routine_write_grant"
            if found.kind == "label":
                # A routine may add its own labels only when its grants name the tool and the agent is at the labels level or above.
                if name not in composio_tools.ROUTINE_WRITE_TOOLS or not composio_tools.allows((run.ctx.composio_apps or {}).get(found.app), "label"):
                    return "denied", "routine_label_not_granted"
                if mode == "plan":
                    return "denied", "plan_mode"
                return "allowed", "routine_label_grant"
        decision = composio_policy.automatic(tool, mode, run.ctx.composio_apps, arguments,
            getattr(run.ctx, "composio_first_use_hit", False),
            uninterrupted=getattr(run, "uninterrupted_access", False),
            outbound_policy=getattr(run, "outbound_policy", "ask"))
        if tool == composio_policy.PREFIX + composio_generic.RUN:
            # A generic call decided without a card is remembered, so the bridge checks it again before it runs.
            key, calls = composio_generic.call_key(arguments), getattr(run.ctx, "composio_auto_calls", None)
            if calls is not None:
                if decision is not None and decision[0] == "allowed":
                    calls.add(key)
                else:
                    calls.discard(key)
        return decision
    if tool in WEB_SEARCH_TOOLS and mode in AUTO_WEB_SEARCH_MODES:
        return "allowed", "auto_web_search"
    if tool in FILE_READ_TOOLS and _is_own_file_read(run, arguments):
        return "allowed", "own_file_read"
    if mode == "full_access" and not tool.startswith("mcp__"):
        return _full_access(tool, run, arguments)
    # Screen grants are turn scoped and are never persisted as command rules.
    if tool in computers.SCREEN_INPUT or tool in computers.SCREEN_READ:
        return computers.automatic(tool, mode, screen_granted=getattr(run, "screen_granted", False))
    return computers.automatic(tool, mode)
