"""What the approval gate settles on its own for a computer tool call.

Every computer call is recorded as an approval and logged; these are the ones
answered without a card, matching what the host flow does in each mode:

    read_file, list_files   allowed in every mode (reading inside the machine,
                            like the CLI's own reads in the workspace)
    write_file              allowed in accept_edits
    exec, write_file        refused in plan (plan changes nothing)

Everything else is put to the person (or a saved command rule, for `exec`).
"""

from app.computers.browser import READ_NAMES as BROWSER_READ_NAMES, INPUT_NAMES as BROWSER_INPUT_NAMES

COMPUTER_TOOL_PREFIX = "mcp__computer__"
BROWSER_READ = frozenset(COMPUTER_TOOL_PREFIX + name for name in BROWSER_READ_NAMES)
BROWSER_INPUT = frozenset(COMPUTER_TOOL_PREFIX + name for name in BROWSER_INPUT_NAMES)
# The host motion graphics server (host_motion_server.py): reads are free, install and render get a card.
# The engines mount it as its own MCP server named "motion" (beside the browser's "computer" server), so a call arrives
# as mcp__motion__<tool>; the mcp__computer__ spelling is accepted too.
MOTION_SERVER = "motion"
MOTION_TOOL_PREFIX = "mcp__motion__"
MOTION_READ_NAMES = ("motion_status", "motion_render_status", "motion_read_playbook")
MOTION_RUN_NAMES = ("motion_install", "motion_render")
MOTION_READ = frozenset(prefix + name for prefix in (COMPUTER_TOOL_PREFIX, MOTION_TOOL_PREFIX) for name in MOTION_READ_NAMES)
MOTION_RUN = frozenset(prefix + name for prefix in (COMPUTER_TOOL_PREFIX, MOTION_TOOL_PREFIX) for name in MOTION_RUN_NAMES)
COMPUTER_EXEC_TOOL = COMPUTER_TOOL_PREFIX + "exec"
SCREEN_INPUT = frozenset(COMPUTER_TOOL_PREFIX + name for name in ("click", "double_click", "move", "drag", "type", "key", "scroll"))
SCREEN_READ = frozenset(COMPUTER_TOOL_PREFIX + name for name in ("screenshot", "wait"))
NATIVE_READ = frozenset(
    COMPUTER_TOOL_PREFIX + "native_" + name
    for name in ("get_desktop_state", "get_window_state", "get_accessibility_tree", "list_apps", "list_windows")
)
NATIVE_INPUT = frozenset(
    COMPUTER_TOOL_PREFIX + "native_" + name
    for name in (
        "launch_app",
        "bring_to_front",
        "click",
        "double_click",
        "right_click",
        "drag",
        "type_text",
        "press_key",
        "hotkey",
        "scroll",
    )
)
SCREEN_READ |= NATIVE_READ
SCREEN_INPUT |= NATIVE_INPUT
SCREEN_READ |= BROWSER_READ
SCREEN_INPUT |= BROWSER_INPUT


def automatic(tool: str, mode: str | None, screen_granted: bool = False) -> tuple[str, str] | None:
    """(status, source) for a call settled without a card, else None."""
    if not isinstance(tool, str) or not tool.startswith((COMPUTER_TOOL_PREFIX, MOTION_TOOL_PREFIX)):
        return None
    if tool in MOTION_READ:
        return "allowed", "computer_motion_read"
    if tool in MOTION_RUN:
        return ("denied", "plan_mode") if mode == "plan" else None
    if tool.startswith(MOTION_TOOL_PREFIX):
        return None  # an unknown motion tool gets a card
    name = tool[len(COMPUTER_TOOL_PREFIX):]
    if tool in BROWSER_READ:
        return "allowed", "computer_browser_read"
    if tool in BROWSER_INPUT:
        if mode == "plan":
            return "denied", "plan_mode"
        return ("allowed", "screen_turn_grant") if screen_granted else None
    if tool in NATIVE_READ:
        return "allowed", "native_screen_read"
    if tool in NATIVE_INPUT:
        # Native host input always gets its own decision, never a whole-turn grant.
        return ("denied", "plan_mode") if mode == "plan" else None
    if name in ("screenshot", "wait"):
        return "allowed", "computer_screen_read"
    if name in ("click", "double_click", "move", "drag", "type", "key", "scroll"):
        if mode == "plan":
            return "denied", "plan_mode"
        return ("allowed", "screen_turn_grant") if screen_granted else None
    if name in ("read_file", "list_files", "exec_status"):
        return "allowed", "computer_read"
    if mode == "plan" and name in ("exec", "write_file"):
        return "denied", "plan_mode"
    if mode == "accept_edits" and name == "write_file":
        return "allowed", "accept_edits"
    return None
