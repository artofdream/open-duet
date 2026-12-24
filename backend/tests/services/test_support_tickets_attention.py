"""Support tickets: the `attention` verdict, one ticket for the same email in two accounts, reading the body when the
subject says too little, and the priority scale. Gmail is a fake."""
import json

import httpx
import pytest
from sqlalchemy import select

from app import composio_tools, memory_mcp_server
from app.db.models import SupportTicket
from app.services import composio_bridge, support_links, support_tickets
from app.services.composio_client import ComposioClient
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import (  # noqa: F401
    ACCOUNT, entry, fake, gmail_account, grant, rule, thread_in)
from tests.services.test_support_tickets import CUSTOMER, MailFake, at, mail, message, tickets  # noqa: F401
from tests.services.test_support_tickets_sort import classify, item, synced  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401

VENDOR = "DataForSEO <billing@dataforseo.example>"


# -- 1. needs_attention ------------------------------------------------------------------------------------------------

async def test_needs_attention_is_stored_as_attention_counted_and_needs_a_priority(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    refused = await classify(sessions, owner, agent, [item("t1", "needs_attention", "API usage paused.", priority=None)])
    assert refused["code"] == "bad_arguments" and (await tickets(sessions))["t1"].status == "review"
    out = await classify(sessions, owner, agent, [item("t1", "needs_attention", "API usage paused: no funds left.", priority="urgent",
                                                       priority_reason="Already stopped.")])
    assert out == {"classified": 1, "skipped": 0}
    row = (await tickets(sessions))["t1"]
    assert (row.status, row.priority, row.summary, row.summary_by) == ("attention", "urgent", "API usage paused: no funds left.", "agent")
    listed = await support_tickets.list_tickets(runtime, agent.id)
    assert listed["counts"]["attention"] == 1 and listed["counts"]["review"] == 1
    assert [t["id"] for t in (await support_tickets.list_tickets(runtime, agent.id, "attention"))["tickets"]] == [row.id]


async def test_the_owner_moves_and_resolves_an_attention_ticket_and_new_mail_keeps_it_there(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    await classify(sessions, owner, agent, [item("t1", "needs_attention", "Balance low.", priority="high")])
    row = (await tickets(sessions))["t1"]
    mail.rows = [message("t1", 1), message("t1", 9), message("t1", 10, sender="owner@example.com")]  # a newer customer mail, then the owner
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].status == "attention"
    moved = await support_tickets.set_status(runtime, agent.id, row.id, "open", None)
    assert moved["status"] == "open"
    again = await support_tickets.set_status(runtime, agent.id, row.id, "attention", None)
    assert again["status"] == "attention"
    done = await support_tickets.set_status(runtime, agent.id, row.id, "resolved", "Topped up.")
    assert done["status"] == "resolved" and done["summary"] == "Topped up."


def test_decide_keeps_attention_on_any_new_mail():
    from tests.services.test_support_tickets import ticket, look
    assert support_tickets.decide(ticket("attention"), look(5, customer=5)) == ("attention", False)
    assert support_tickets.decide(ticket("attention"), look(5, owner_last=True)) == ("attention", False)


def test_every_tool_schema_carries_the_new_verdict_and_the_new_scales():
    tool = composio_tools.BY_NAME[composio_tools.TICKET_CLASSIFY]
    verdict = tool.properties["items"]["items"]["properties"]["verdict"]["enum"]
    assert verdict == ["needs_reply", "needs_attention", "waiting_on_customer", "not_support"]
    memory = next(t for t in memory_mcp_server.TOOLS if t["name"] == "support_ticket_classify")
    assert memory["inputSchema"]["properties"]["items"] == tool.properties["items"]
    for text in (tool.description, memory["description"], support_tickets.sort_prompt([])):
        assert "needs_attention" in text and "API balance" in text and "request for credit, a grant or a discount" in text
        assert "already stopped" in text
    # the connected-apps tool names the Gmail tool; the memory server (no connected-apps server in a sort run) names its own
    assert "gmail_fetch_thread" in tool.description and "support_ticket_read_thread" not in tool.description
    assert "support_ticket_read_thread" in memory["description"] and "gmail_fetch_thread" not in memory["description"]
    assert "support_ticket_read_thread" in support_tickets.sort_prompt([])


async def test_the_memory_path_records_the_new_verdict_too(world, mail, sessions, owner):
    from tests.services.test_support_tickets_memory import via_memory
    runtime, agent = await synced(world, mail, sessions, "t1")
    out = await via_memory(sessions, owner, agent.id, [item("t1", "needs_attention", "Domain expires soon.", priority="urgent")])
    assert out == {"classified": 1, "skipped": 0}
    assert (await tickets(sessions))["t1"].status == "attention"


# -- 4. the priority scale ---------------------------------------------------------------------------------------------

def test_the_priority_scale_puts_credit_requests_at_normal_and_privacy_and_refunds_at_urgent():
    text = support_tickets.sort_prompt([])
    assert "urgent = a data-deletion or privacy request, a refund, chargeback or unauthorized-charge risk" in text
    assert "a cancellation by an upset customer" in text and "a legal threat" in text
    assert "normal = an ordinary question or a request for credit, a grant or a discount" in text
    assert "money," not in text  # the old rule that made every request involving money urgent is gone
    assert "high = a clear product problem or a paying customer waiting" in text


async def test_a_hand_set_priority_is_kept_by_a_later_verdict_free_sync(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1")
    row = (await tickets(sessions))["t1"]
    await support_tickets.set_priority(runtime, agent.id, row.id, "low")
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].priority == "low"


# -- 3. reading the body -----------------------------------------------------------------------------------------------

@pytest.mark.parametrize("subject,generic", [("Re: Checking in", True), ("FWD: invoice 22", True), ("Hello", True), (None, True),
                                             ("Where is my refund for order 1234?", False)])
def test_which_subjects_are_generic(subject, generic):
    assert support_tickets.generic_subject(subject) is generic


async def test_a_not_support_verdict_on_a_generic_subject_that_blames_the_subject_is_refused(world, mail, sessions, owner):
    runtime, agent = await synced(world, mail, sessions, "t1", "t2")
    async with sessions() as db:
        for row in (await db.execute(select(SupportTicket).order_by(SupportTicket.id))).scalars():
            row.subject = "Re: Checking in" if row.thread_id == "t1" else "Where is my order #1234 please?"
        await db.commit()
    bad = await classify(sessions, owner, agent, [item("t1", "not_support", "The subject alone does not show a customer asking for help.", priority=None),
                                                  item("t2", "not_support", "The subject alone is unclear.", priority=None)])
    assert bad["code"] == "read_thread_first" and "t1" in bad["error"] and "t2" not in bad["error"] and len(bad["error"]) < 220 and "support_ticket_read_thread" in bad["error"]
    assert {t.status for t in (await tickets(sessions)).values()} == {"review"}   # nothing recorded
    fine = await classify(sessions, owner, agent, [item("t1", "not_support", "After reading the thread: a thank-you note, no ask.", priority=None),
                                                   item("t2", "not_support", "The subject is a promo.", priority=None)])
    assert fine == {"classified": 2, "skipped": 0}
    from tests.services.test_support_tickets_memory import via_memory
    runtime, agent = await synced(world, mail, sessions, "t9")
    async with sessions() as db:
        (await db.execute(select(SupportTicket).where(SupportTicket.thread_id == "t9"))).scalar_one().subject = "Re: hi"
        await db.commit()
    refused = await via_memory(sessions, owner, agent.id, [item("t9", "not_support", "Subject only; unclear.", priority=None)])
    assert refused["code"] == "read_thread_first"


def test_the_prompt_demands_reading_and_marks_generic_lines_and_shows_the_snippet():
    rows = [SupportTicket(id=1, owner_id="o", agent_id=1, account_id="ca_a", thread_id="t1", status="review", customer=CUSTOMER, subject="Re: Checking in"),
            SupportTicket(id=2, owner_id="o", agent_id=1, account_id="ca_a", thread_id="t2", status="review", customer=CUSTOMER, subject="A long clear subject line")]
    links = {"aliases": {}, "snippets": {"1": "Hi, any update on my invoice?"}}
    text = support_tickets.sort_prompt(rows, None, links)
    assert "you MUST read the thread with support_ticket_read_thread" in text and "may not give not_support with a reason that says the subject is unclear" in text
    first, second = [l for l in text.splitlines() if l.startswith("- thread_id")]
    assert "READ THE THREAD FIRST" in first and "latest_message_preview=Hi, any update on my invoice?" in first
    assert "READ THE THREAD FIRST" not in second and "latest_message_preview" not in second


async def test_sync_keeps_a_snippet_of_the_latest_customer_message_and_none_when_the_fetch_has_none(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    long = "x" * 500
    mail.rows = [{**message("t1", 1), "snippet": long}, message("t2", 2), {**message("t3", 3), "preview": {"body": "From the preview"}}]
    await support_tickets.sync(runtime, agent.id)
    found, links = await tickets(sessions), support_links.load(agent.id)
    assert len(support_links.snippet_of(links, found["t1"].id)) == 200
    assert support_links.snippet_of(links, found["t2"].id) is None   # nothing is invented
    assert support_links.snippet_of(links, found["t3"].id) == "From the preview"


# -- 2. one ticket for the same email in two accounts ----------------------------------------------------------------

class TwoAccounts(MailFake):
    by_account: dict = {}
    current = None

    def handler(self, request):
        if request.url.path.endswith("/execute"):
            self.current = json.loads(request.content).get("account")
        return super().handler(request)

    def gmail(self, slug, args):
        if slug == "GMAIL_FETCH_EMAILS":
            return {"messages": list(self.by_account.get(self.current, []))}
        return super().gmail(slug, args)


@pytest.fixture
async def two(monkeypatch):
    fake = TwoAccounts()
    fake.by_account = {}
    monkeypatch.setattr(composio_bridge, "make_client", lambda key: ComposioClient(key, transport=httpx.MockTransport(fake.handler)))
    fake.accounts += [gmail_account("ca_g"), gmail_account("ca_h")]
    return fake


async def both(world, sessions, shares=None):
    runtime, engine, agent = world
    await grant(sessions, agent, shares or {}, accounts=("ca_g", "ca_h"))
    return runtime, agent


async def all_tickets(sessions):
    async with sessions() as db:
        return list((await db.execute(select(SupportTicket).order_by(SupportTicket.id))).scalars())


async def test_the_same_email_in_two_accounts_is_one_ticket_and_a_reply_on_either_side_updates_it(world, two, sessions):
    runtime, agent = await both(world, sessions)
    two.by_account = {"ca_g": [message("g1", 1, subject="Re: Credit request")], "ca_h": [message("h1", 1, subject="credit request")]}
    result = await support_tickets.sync(runtime, agent.id)
    rows = await all_tickets(sessions)
    assert len(rows) == 1 and result["created"] == 1 and rows[0].account_id == "ca_g"
    assert support_links.ticket_for(support_links.load(agent.id), "ca_h", "h1") == rows[0].id
    # a later customer reply seen first in account B updates the one ticket
    two.by_account["ca_h"] = [message("h1", 1, subject="credit request"), message("h1", 5, subject="credit request")]
    await support_tickets.sync(runtime, agent.id)
    rows = await all_tickets(sessions)
    assert len(rows) == 1 and rows[0].last_customer_at is not None and rows[0].last_message_at.replace(tzinfo=None) >= at(5).replace(tzinfo=None)


@pytest.mark.parametrize("other", [
    {"sender": "Bob <bob@customer.example>"},          # another customer
    {"subject": "A different subject"},                # another subject
    {"hours": 2},                                      # more than a minute apart
])
async def test_mail_that_differs_is_not_merged(world, two, sessions, other):
    runtime, agent = await both(world, sessions)
    second = {"thread": "h1", "hours": 1, **other}
    two.by_account = {"ca_g": [message("g1", 1)],
                      "ca_h": [message(second["thread"], second["hours"], **{k: v for k, v in second.items() if k in ("sender", "subject")})]}
    await support_tickets.sync(runtime, agent.id)
    assert len(await all_tickets(sessions)) == 2


async def test_a_thread_outside_account_bs_share_is_never_read_or_aliased(world, two, sessions):
    runtime, agent = await both(world, sessions)
    r = rule(50)
    outside = thread_in(r, False)
    shares = {"gmail": {"ca_g": {"rule": None} if False else entry(0), "ca_h": entry(50)}}
    await grant(sessions, agent, {"gmail": {"ca_h": entry(50)}}, accounts=("ca_g", "ca_h"))
    two.by_account = {"ca_g": [message("g1", 1)], "ca_h": [message(outside, 1)]}
    await support_tickets.sync(runtime, agent.id)
    rows = await all_tickets(sessions)
    assert [t.account_id for t in rows] == ["ca_g"] and support_links.load(agent.id)["aliases"] == {}


async def test_a_merged_ticket_is_shown_while_any_of_its_accounts_is_visible(world, two, sessions):
    runtime, agent = await both(world, sessions)
    two.by_account = {"ca_g": [message("g1", 1)], "ca_h": [message("h1", 1)]}
    await support_tickets.sync(runtime, agent.id)
    ticket = (await all_tickets(sessions))[0]
    assert len((await support_tickets.list_tickets(runtime, agent.id))["tickets"]) == 1
    await grant(sessions, agent, {}, accounts=("ca_h",))                       # ca_g is no longer selected
    assert len((await support_tickets.list_tickets(runtime, agent.id))["tickets"]) == 1
    assert await support_tickets.thread(runtime, agent.id, ticket.id) is not None
    await grant(sessions, agent, {"gmail": {"ca_h": {"bad": "rule"}}}, accounts=("ca_h",))   # a damaged rule hides it
    assert (await support_tickets.list_tickets(runtime, agent.id))["tickets"] == []
    await grant(sessions, agent, {}, accounts=())
    assert (await support_tickets.list_tickets(runtime, agent.id))["tickets"] == []


async def test_merge_duplicates_keeps_the_more_advanced_record_and_the_higher_priority(world, two, sessions):
    runtime, agent = await both(world, sessions)
    async with sessions() as db:
        for account, thread, status, priority, summary in (("ca_g", "g1", "ignored", "urgent", "Not support."),
                                                           ("ca_h", "h1", "open", "normal", "Needs a reply."),
                                                           ("ca_g", "g2", "review", None, None), ("ca_h", "h2", "resolved", "low", "Done."),
                                                           ("ca_g", "g3", "open", None, None)):
            db.add(SupportTicket(owner_id=agent.owner_id, agent_id=agent.id, account_id=account, thread_id=thread, status=status,
                                 subject="Same mail" if thread != "g3" else "Other mail", customer=CUSTOMER, priority=priority, summary=summary,
                                 last_message_at=at(1) if thread in ("g1", "h1") else at(3) if thread != "g3" else at(1)))
        await db.commit()
    assert await support_tickets.merge_duplicates(runtime, agent.id + 999) is None
    assert await support_tickets.merge_duplicates(runtime, agent.id) == {"merged": 2}
    rows = {t.thread_id: t for t in await all_tickets(sessions)}
    assert set(rows) == {"h1", "h2", "g3"}      # the more advanced of each pair stays; an unrelated ticket is untouched
    assert (rows["h1"].status, rows["h1"].summary, rows["h1"].priority) == ("open", "Needs a reply.", "urgent")   # higher priority kept
    assert (rows["h2"].status, rows["h2"].summary, rows["h2"].priority) == ("resolved", "Done.", "low")
    links = support_links.load(agent.id)
    assert support_links.ticket_for(links, "ca_g", "g1") == rows["h1"].id and support_links.ticket_for(links, "ca_g", "g2") == rows["h2"].id
    assert await support_tickets.merge_duplicates(runtime, agent.id) == {"merged": 0}   # nothing left to merge
    # a later sync that sees the folded thread again does not bring the duplicate back
    two.by_account = {"ca_g": [message("g1", 1, subject="Same mail")], "ca_h": []}
    await support_tickets.sync(runtime, agent.id)
    assert len(await all_tickets(sessions)) == 3


async def test_merge_duplicates_skips_tickets_the_shares_hide(world, two, sessions):
    runtime, agent = await both(world, sessions)
    async with sessions() as db:
        for account in ("ca_g", "ca_h"):
            db.add(SupportTicket(owner_id=agent.owner_id, agent_id=agent.id, account_id=account, thread_id=f"{account}-t", status="open",
                                 subject="Same", customer=CUSTOMER, last_message_at=at(1)))
        await db.commit()
    await grant(sessions, agent, {}, accounts=("ca_g",))   # ca_h is not selected: its ticket is hidden and is not folded
    assert await support_tickets.merge_duplicates(runtime, agent.id) == {"merged": 0}
    assert len(await all_tickets(sessions)) == 2
