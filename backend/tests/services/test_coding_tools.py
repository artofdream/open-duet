"""The "Coding tools" agent setting: what each engine is given, and that it is off unless chosen."""
from pathlib import Path
from types import SimpleNamespace

from app.services import codex_adapter, local_claude_runner
from app.services.local_claude_stream import summarize_tool
from app.templates import catalog


def args(**more):
    return local_claude_runner.build_args(Path("claude"), "s", tools=True, **more)


def test_claude_gets_the_coding_tools_only_when_on():
    plain, coding = args(), args(coding=True)
    assert plain[plain.index("--tools") + 1] == local_claude_runner.TOOL_NAMES and "--disable-slash-commands" in plain
    names = coding[coding.index("--tools") + 1].split(",")
    assert {"Read", "Bash", "WebSearch", "WebFetch", "Agent", "Skill"} <= set(names) and "--disable-slash-commands" not in coding
    # Everything else is as before: the app is still asked, and the person's own MCP servers stay out.
    assert "--strict-mcp-config" in coding and coding[coding.index("--permission-prompt-tool") + 1] == "stdio"
    locked = local_claude_runner.build_args(Path("claude"), "s", coding=True)
    assert locked[-len(local_claude_runner.LOCKDOWN_ARGS):] == local_claude_runner.LOCKDOWN_ARGS


def test_codex_gets_network_only_in_the_workspace_sandbox():
    def policy(mode, coding):
        turn = SimpleNamespace(ctx=SimpleNamespace(coding_tools=coding), computer=None, policy=codex_adapter.codex_policy(mode, True))
        turn_class = next(c for c in vars(codex_adapter).values() if isinstance(c, type) and "_sandbox_policy" in vars(c))
        return turn_class._sandbox_policy(turn)

    assert policy("ask", True) == {"type": "workspaceWrite", "networkAccess": True}
    assert policy("ask", False) == {"type": "workspaceWrite"}
    assert policy("plan", True) == {"type": "readOnly"}


def test_the_coding_worker():
    t = catalog.get("engineering-coding")
    assert t.coding_tools and t.category == "engineering" and t.available
    assert [other.id for other in catalog.TEMPLATES if other.coding_tools] == [t.id]
    assert {r.id for r in t.routines} == {"review-pr", "ci-check", "issue-triage"}   # the ones that only read
    assert "Never merge" in t.full_instructions and "Scheduled runs only read" in t.full_instructions


def test_the_timeline_says_what_the_new_tools_did():
    assert summarize_tool("WebFetch", {"url": "https://example.com"}) == "https://example.com"
    assert summarize_tool("Agent", {"description": "find the bug"}) == "find the bug"
