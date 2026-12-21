"""Access table and scope enforcement for the outward MCP gateway (BL-192).

Every tool must have an explicit entry in TOOL_ACCESS (`read`, `write`, or `manage`).
An unclassified tool — or any chrome_* / admin / approval / delete tool — is
always refused to every caller regardless of scope.
"""

from typing import Literal

AccessLevel = Literal["read", "write", "manage"]

TOOL_ACCESS: dict[str, AccessLevel] = {
    "list_agents": "read",
    "get_agent_profile": "read",
    "list_threads": "read",
    "read_thread": "read",
    "search": "read",
    "get_status": "read",
    "wait_for_thread": "read",
    "create_thread": "write",
    "send_message": "write",
    "stop_thread": "write",
    "rename_thread": "write",
    "list_engines": "read",
    "list_rooms": "read",
    "read_room": "read",
    "wait_for_room": "read",
    "post_room_message": "write",
    "create_agent": "manage",
    "update_agent_profile": "manage",
    "set_agent_model": "manage",
    "switch_task": "manage",
    "set_thread_model": "manage",
    "edit_user_message": "manage",
    "create_room": "manage",
    "update_room": "manage",
}


def required_level(tool_name: str) -> AccessLevel | None:
    """Return 'read', 'write', or None if `tool_name` is unclassified/forbidden."""
    if not isinstance(tool_name, str) or tool_name.startswith("chrome_"):
        return None
    return TOOL_ACCESS.get(tool_name)


def token_access_level(scopes: tuple[str, ...]) -> AccessLevel:
    """Highest MCP access level held by `scopes`."""
    if "mcp_manage" in scopes or "admin" in scopes:
        return "manage"
    if "mcp_write" in scopes or "admin" in scopes:
        return "write"
    return "read"


def scopes_allow_tool(scopes: tuple[str, ...], tool_name: str) -> bool:
    """Whether `scopes` permit calling `tool_name`. Missing entries return False."""
    level = required_level(tool_name)
    if level is None:
        return False
    has_read = "mcp" in scopes or "mcp_write" in scopes or "mcp_manage" in scopes or "admin" in scopes
    if not has_read:
        return False
    if level == "read":
        return True
    if level == "manage":
        return "mcp_manage" in scopes or "admin" in scopes
    return "mcp_write" in scopes or "mcp_manage" in scopes or "admin" in scopes


def scope_refusal(tool_name: str) -> str:
    """Actionable refusal message naming the required token access."""
    level = required_level(tool_name)
    if level is None:
        return f"Tool '{tool_name}' is not available through the outward MCP gateway."
    if level == "write":
        return (
            f"This token is read only: {tool_name} modifies or runs conversations. "
            "Make a new device token in Settings with 'Can send messages' access."
        )
    if level == "manage":
        return (
            f"This token cannot manage agents or rooms: {tool_name} requires MCP management access. "
            "Make a new device token in Settings with 'Manage agents and rooms' access."
        )
    return (
        f"This token lacks MCP read access required for {tool_name}. "
        "Make an 'Outside AI app (MCP)' device token in Settings."
    )
