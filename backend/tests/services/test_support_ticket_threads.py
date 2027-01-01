"""One conversation per ticket in the Tickets chat box: creation with the ticket starter, reuse, the queue conversation, the
persisted mapping, validation, closing and a fresh conversation on reopen, the context rollover and the smaller thread reads
inside a ticket's own conversation. Gmail and the engine are fakes."""
import pytest

from app.db.models import Agent, SupportTicket, Thread
from app.services import agent_store, support_settings, support_ticket_threads as threads, support_ticket_tools as tools, support_tickets
from app.services import thread_store as store
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import ACCOUNT, entry, fake, gmail_account, grant, rule, thread_in  # noqa: F401
from tests.services.test_support_tickets import CUSTOMER, mail, message, tickets  # noqa: F401
from tests.services.test_support_tickets_sort import synced
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401


def recorder():
    sent = []

    async def send(thread_id, prompt, **kwargs):
        sent.append((thread_id, prompt, kwargs))
    return sent, send


async def two(world, mail, sessions):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    found = await tickets(sessions)
    return runtime, agent, found["t1"].id, found["t2"].id


async def test_the_first_message_creates_the_ticket_conversation_with_the_starter_and_the_second_reuses_it(world, mail, sessions, owner):
    runtime, agent, one, other = await two(world, mail, sessions)
    sent, send = recorder()
    first = await support_tickets.chat(runtime, agent.id, "what does she need?", ticket_id=one, send_turn=send)
    second = await support_tickets.chat(runtime, agent.id, "draft it", ticket_id=one, send_turn=send)
    assert first["created"] is True and second["created"] is False and first["thread_id"] == second["thread_id"]
    assert f"Open Dots ticket id: {one}" in sent[0][1] and "ONE support ticket" in sent[0][1]
    assert sent[0][1].endswith(support_tickets.OWNER_MARK + "what does she need?") and sent[1][1] == "draft it"
    assert sent[0][2] == {"setup_allowed": False, "configuration_allowed": False, "builtin_apps_off": True, "tickets_only": True}
    async with sessions() as db:
        thread = await db.get(Thread, first["thread_id"])
    assert thread.agent_id == agent.id and thread.title.startswith(f"Ticket #{one}: ")
    # another ticket gets another conversation; nothing touches the queue conversation
    third = await support_tickets.chat(runtime, agent.id, "hi", ticket_id=other, send_turn=send)
    assert third["created"] is True and third["thread_id"] != first["thread_id"]
    assert support_settings.load(agent.id)["chat_thread_id"] is None
    assert support_settings.load(agent.id)["open_conversations"] == 2


async def test_no_ticket_id_uses_the_one_queue_conversation_and_keeps_the_prefix_working(world, mail, sessions, owner):
    runtime, agent, one, other = await two(world, mail, sessions)
    sent, send = recorder()
    ticket_thread = await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=send)
    queue = await support_tickets.chat(runtime, agent.id, f"[Ticket #{other} · x · y] resolve it", send_turn=send)
    again = await support_tickets.chat(runtime, agent.id, "list the urgent ones", send_turn=send)
    assert queue["thread_id"] == again["thread_id"] != ticket_thread["thread_id"] and again["created"] is False
    assert support_tickets.QUEUE_STARTER in sent[1][1] and "do not do long ticket research here" in support_tickets.QUEUE_STARTER
    assert support_settings.load(agent.id)["chat_thread_id"] == queue["thread_id"]


async def test_the_mapping_persists_and_a_deleted_thread_is_dropped(world, mail, sessions, owner):
    runtime, agent, one, _ = await two(world, mail, sessions)
    sent, send = recorder()
    first = await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=send)
    assert threads.load(agent.id) == {one: {"thread_id": first["thread_id"], "closed": False}}   # read back from the file
    assert (await support_tickets.get_settings(runtime, agent.id))["ticket_conversations"] == [{"ticket_id": one, "thread_id": first["thread_id"], "closed": False}]
    async with sessions() as db:
        await store.delete_thread(db, first["thread_id"])
    settings = await support_tickets.get_settings(runtime, agent.id)
    assert settings["ticket_conversations"] == [] and settings["open_conversations"] == 0
    fresh = await support_tickets.chat(runtime, agent.id, "again", ticket_id=one, send_turn=send)
    assert fresh["created"] is True and fresh["thread_id"] != first["thread_id"] and "ONE support ticket" in sent[-1][1]


async def test_a_failed_first_message_leaves_no_mapping(world, mail, sessions, owner):
    runtime, agent, one, _ = await two(world, mail, sessions)

    async def broken(thread_id, prompt, **kw):
        raise RuntimeError("engine down")

    with pytest.raises(RuntimeError):
        await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=broken)
    assert threads.load(agent.id) == {}


async def test_the_ticket_id_is_checked_against_this_owners_agent(world, mail, sessions, owner):
    runtime, agent, one, _ = await two(world, mail, sessions)
    sent, send = recorder()
    assert (await support_tickets.chat(runtime, agent.id, "a", ticket_id=999999, send_turn=send))["code"] == "ticket_not_found"
    assert await support_tickets.chat(runtime, 987654, "a", ticket_id=one, send_turn=send) is None
    async with sessions() as db:
        other = await agent_store.create_agent(db, owner_id=owner, name="Other")
        theirs = SupportTicket(owner_id=owner, agent_id=other.id, account_id=ACCOUNT, thread_id="theirs", status="review", customer=CUSTOMER)
        db.add(theirs)
        await db.commit()
        theirs_id = theirs.id
    assert (await support_tickets.chat(runtime, agent.id, "a", ticket_id=theirs_id, send_turn=send))["code"] == "ticket_not_found"
    assert sent == [] and threads.load(agent.id) == {} and threads.load(other.id) == {}


@pytest.mark.parametrize("status", ["resolved", "skipped", "ignored"])
async def test_a_closed_ticket_is_marked_closed_and_a_reopened_one_starts_fresh_with_a_summary(world, mail, sessions, owner, status):
    runtime, agent, one, other = await two(world, mail, sessions)
    sent, send = recorder()
    first = await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=send)
    await support_tickets.chat(runtime, agent.id, "b", ticket_id=other, send_turn=send)
    assert (await support_tickets.set_status(runtime, agent.id, one, status, "done"))["status"] == status
    assert threads.get(agent.id, one) == {"thread_id": first["thread_id"], "closed": True} and threads.get(agent.id, other)["closed"] is False
    # still closed: the follow-up (a standard answer, say) stays in the same conversation
    same = await support_tickets.chat(runtime, agent.id, "save it as a standard answer", ticket_id=one, send_turn=send)
    assert same["thread_id"] == first["thread_id"] and same["created"] is False
    assert (await support_tickets.set_status(runtime, agent.id, one, "open", None))["status"] == "open"
    fresh = await support_tickets.chat(runtime, agent.id, "she wrote again", ticket_id=one, send_turn=send)
    assert fresh["created"] is True and fresh["thread_id"] != first["thread_id"]
    prompt = sent[-1][1]
    assert "Earlier conversation about this ticket (closed)" in prompt and "Where is my order?" in prompt and f"status now open" in prompt
    assert prompt.endswith(support_tickets.OWNER_MARK + "she wrote again") and threads.get(agent.id, one)["closed"] is False


async def test_a_ticket_closed_by_the_agents_update_tool_is_marked_closed(world, mail, sessions, owner):
    runtime, agent, one, _ = await two(world, mail, sessions)
    sent, send = recorder()
    await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=send)
    async with sessions() as db:
        row = await db.get(Agent, agent.id, populate_existing=True)
        out = await tools.run_from_memory(db, owner, row, tools.UPDATE, {"ticket_ids": [one], "status": "skipped"}, turn_id=3, rt=runtime)
    assert out["updated"] == 1 and threads.get(agent.id, one)["closed"] is True


async def test_a_conversation_over_the_context_limit_rolls_over_with_a_summary(world, mail, sessions, owner):
    runtime, agent, one, _ = await two(world, mail, sessions)
    sent, send = recorder()
    first = await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=send)
    async with sessions() as db:
        await store.append_event(db, first["thread_id"], "turn.completed", {"status": "succeeded", "usage": {"context_tokens": threads.CONTEXT_LIMIT}})
    assert (await support_tickets.chat(runtime, agent.id, "b", ticket_id=one, send_turn=send))["thread_id"] == first["thread_id"]   # at the limit: kept
    async with sessions() as db:
        await store.append_event(db, first["thread_id"], "turn.completed", {"status": "succeeded", "usage": {"context_tokens": threads.CONTEXT_LIMIT + 1}})
    rolled = await support_tickets.chat(runtime, agent.id, "c", ticket_id=one, send_turn=send)
    assert rolled["created"] is True and rolled["thread_id"] != first["thread_id"]
    assert "Earlier conversation about this ticket (closed)" in sent[-1][1] and threads.get(agent.id, one)["thread_id"] == rolled["thread_id"]


async def read_with(sessions, owner, runtime, agent_id, ticket_id, compact):
    async with sessions() as db:
        agent = await db.get(Agent, agent_id, populate_existing=True)
        return await tools.run_from_memory(db, owner, agent, tools.READ_THREAD, {"ticket_id": ticket_id}, turn_id=3, rt=runtime, compact=compact)


async def test_reads_inside_a_ticket_conversation_are_smaller_and_elsewhere_unchanged(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    (ticket,) = (await tickets(sessions)).values()
    original = mail.gmail
    rows = [{"messageId": f"m{i}", "threadId": "t1", "sender": CUSTOMER, "messageText": f"{i}-" + "y" * 3000} for i in range(12)]
    mail.gmail = lambda slug, args: {"messages": rows} if slug == "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" else original(slug, args)
    plain = await read_with(sessions, owner, runtime, agent.id, ticket.id, False)
    small = await read_with(sessions, owner, runtime, agent.id, ticket.id, True)
    assert len(plain["messages"]) == 12 and max(len(m["text"]) for m in plain["messages"]) == 2500 and "omitted" not in plain["note"]
    assert len(small["messages"]) <= tools.COMPACT_MESSAGES and max(len(m["text"]) for m in small["messages"]) <= tools.COMPACT_CHARS
    assert sum(len(m["text"]) for m in small["messages"]) <= tools.COMPACT_TOTAL and small["older_not_shown"] is True
    assert small["messages"][-1]["text"].startswith("11-") and "Older messages" in small["note"]   # the newest are kept, in order
    firsts = [int(m["text"].split("-")[0]) for m in small["messages"]]
    assert firsts == sorted(firsts)


def test_the_ticket_note_asks_to_summarise_instead_of_pasting_thread_text():
    from app.services import memory_bridge
    assert "Do not paste long thread text back" in memory_bridge.TICKET_NOTE


async def test_only_a_ticket_conversations_thread_counts_as_one(world, mail, sessions, owner):
    runtime, agent, one, _ = await two(world, mail, sessions)
    sent, send = recorder()
    mine = await support_tickets.chat(runtime, agent.id, "a", ticket_id=one, send_turn=send)
    queue = await support_tickets.chat(runtime, agent.id, "q", send_turn=send)
    assert threads.is_ticket_thread(agent.id, mine["thread_id"]) is True and threads.is_ticket_thread(agent.id, queue["thread_id"]) is False
    assert threads.is_ticket_thread(987654, mine["thread_id"]) is False
