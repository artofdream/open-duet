"""An unattended turn (the headless ticket sort) never parks on an approval card: the tools of a sort are decided by the
policy, and any other tool is denied at once and remembered (through a real runtime and a child process playing the CLI)."""
from app.services import decision_log
from tests.services.thread_harness import (  # noqa: F401
    ReadyClaude, cleanup, cli, events_of, finished, new_thread, owner, pending_approval, reload, rt, sessions, tools_on, types_of)

BASH = {"type": "tool", "tool_name": "Bash", "tool_input": {"command": "git status -s"}}
CLASSIFY = {"type": "tool", "tool_name": "mcp__memory__support_ticket_classify", "tool_input": {"items": []}}


def events():
    items, _ = decision_log.read_page(limit=200)
    return list(reversed(items))


async def test_a_tool_that_would_need_a_card_is_denied_at_once_and_recorded_when_the_turn_is_unattended(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(BASH)
    await rt.send_turn(thread.id, "sort", no_approval_cards=True)
    await finished(sessions, thread.id)           # it ends by itself: nothing waits for a person
    log = events()
    assert [e["event"] for e in log] == ["denied"] and log[0]["source"] == "needs_approval_unattended"
    assert rt.approval_refusals[thread.id] == ["Bash"]


async def test_the_same_tool_in_an_ordinary_turn_still_shows_a_card(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(BASH)
    await rt.send_turn(thread.id, "status")
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == "Bash" and thread.id not in rt.approval_refusals
    assert await rt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)


async def test_a_sort_tool_is_allowed_without_a_card_in_an_unattended_turn(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(CLASSIFY)
    await rt.send_turn(thread.id, "sort", no_approval_cards=True)
    await finished(sessions, thread.id)
    log = events()
    assert log and all(e["event"] == "auto_allowed" for e in log) and log[0]["source"] == "support_ticket"
    assert thread.id not in rt.approval_refusals


READ_FILE = {"type": "tool", "tool_name": "Read", "tool_input": {"file_path": "memory/support-triage.md"}}
DRAFT = {"type": "tool", "tool_name": "mcp__memory__support_ticket_draft_reply", "tool_input": {"ticket_id": 1, "body": "Hi"}}
LIST = {"type": "tool", "tool_name": "mcp__memory__support_tickets_list", "tool_input": {}}


async def test_a_tickets_chat_turn_denies_the_shell_and_file_tools_at_once_without_a_card(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(BASH)
    await rt.send_turn(thread.id, "draft a reply", tickets_only=True)
    await finished(sessions, thread.id)           # no card: it ends by itself
    log = events()
    assert [e["event"] for e in log] == ["denied"] and log[0]["source"] == "tickets_turn_no_workspace_tools"


async def test_a_tickets_chat_turn_denies_a_notes_file_read_but_keeps_the_ticket_tools(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(READ_FILE)
    await rt.send_turn(thread.id, "draft a reply", tickets_only=True)
    await finished(sessions, thread.id)
    assert [e["source"] for e in events()] == ["tickets_turn_no_workspace_tools"]
    thread = await new_thread(sessions, owner)
    cli.script(LIST)
    await rt.send_turn(thread.id, "list", tickets_only=True)
    await finished(sessions, thread.id)
    assert events()[-1]["event"] == "auto_allowed" and events()[-1]["source"] == "support_ticket_read"


async def test_a_draft_in_a_tickets_chat_shows_the_owners_card_and_in_an_unattended_sort_is_denied(rt, sessions, cli, tools_on, owner):
    thread = await new_thread(sessions, owner)
    cli.script(DRAFT)
    await rt.send_turn(thread.id, "draft", tickets_only=True)
    approval = await pending_approval(sessions, thread.id)
    assert approval.tool == "mcp__memory__support_ticket_draft_reply"
    assert await rt.answer_approval(approval.id, "deny")
    await finished(sessions, thread.id)
    sort = await new_thread(sessions, owner)
    cli.script(DRAFT)
    await rt.send_turn(sort.id, "sort", no_approval_cards=True, tickets_only=True)
    await finished(sessions, sort.id)
    assert events()[-1]["event"] == "denied" and events()[-1]["source"] == "needs_approval_unattended"
    assert rt.approval_refusals[sort.id] == ["mcp__memory__support_ticket_draft_reply"]
