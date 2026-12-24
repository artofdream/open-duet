"""Support tickets (BL-196): status rules, reopen on a customer reply, the share of the mailbox, the agent's summary on
close, and the chat about one ticket. Gmail is a fake; nothing here touches a real mailbox."""
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app import composio_tools, gmail_share
from app.db.models import SupportTicket, Thread
from app.services import composio_bridge, composio_service, support_tickets
from app.services.support_tickets import ThreadView, decide, thread_views
from tests.services.test_composio_bridge import world  # noqa: F401
from tests.services.test_composio_gmail_share import (  # noqa: F401
    ACCOUNT, GmailFake, entry, fake, gmail_account, grant, rule, thread_in)
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: F401

# Mail times are set a day ahead of the real clock, because the app stamps a status change with the real time and a
# reopen needs a customer message newer than that.
T0 = datetime.now(UTC).replace(microsecond=0) + timedelta(days=1)
OWNER = "owner@example.com"
CUSTOMER = "Ada <ada@customer.example>"


def at(hours):
    return T0 + timedelta(hours=hours)


def millis(when):
    return str(int(when.timestamp() * 1000))


def message(thread, hours, sender=CUSTOMER, subject="Where is my order?", labels=()):
    return {"messageId": f"m_{thread}_{hours}", "threadId": thread, "sender": sender, "subject": subject,
            "internalDate": millis(at(hours)), "labelIds": list(labels)}


class MailFake(GmailFake):
    """A mailbox whose messages the test sets. One page; writes are recorded in `executes` like every call."""
    rows: list = []

    def gmail(self, slug, args):
        if slug == "GMAIL_FETCH_EMAILS":
            return {"messages": list(self.rows)}
        return super().gmail(slug, args)


@pytest.fixture
async def mail(monkeypatch):
    fake = MailFake()
    fake.rows = []
    from app.services.composio_client import ComposioClient
    import httpx
    monkeypatch.setattr(composio_bridge, "make_client", lambda key: ComposioClient(key, transport=httpx.MockTransport(fake.handler)))
    fake.accounts.append(gmail_account())
    return fake


async def tickets(sessions):
    async with sessions() as db:
        return {t.thread_id: t for t in (await db.execute(select(SupportTicket))).scalars()}


# -- the pure rule -----------------------------------------------------------------------------------------------------

def ticket(status, *, seen=1, changed=2):
    return SimpleNamespace(status=status, last_customer_at=at(seen), status_changed_at=at(changed))


def look(last, *, owner_last=False, customer=None):
    return ThreadView(at(last), owner_last, at(customer) if customer is not None else None, "s", "c")


def test_a_thread_with_no_customer_message_is_never_a_ticket():
    assert decide(None, look(5, owner_last=True)) is None


def test_a_new_ticket_always_starts_in_review():
    assert decide(None, look(5, customer=5)) == ("review", False)
    assert decide(None, look(6, owner_last=True, customer=5)) == ("review", False)


def test_a_review_ticket_stays_in_review_and_a_reply_on_a_not_support_ticket_returns_to_review():
    assert decide(ticket("review"), look(5, customer=5)) == ("review", False)
    assert decide(ticket("ignored", seen=1, changed=2), look(9, customer=9)) == ("review", False)


@pytest.mark.parametrize("status", ["waiting", "resolved"])
def test_a_newer_customer_reply_reopens_a_waiting_or_resolved_ticket(status):
    assert decide(ticket(status), look(9, customer=9)) == ("open", True)


def test_a_reply_that_arrived_before_the_status_change_does_not_reopen():
    # the customer wrote at hour 3, the owner resolved at hour 4 without the app having seen that reply yet
    assert decide(ticket("resolved", seen=1, changed=4), look(3, customer=3)) == ("resolved", False)


def test_a_customer_message_seen_already_does_not_reopen():
    assert decide(ticket("resolved", seen=5, changed=2), look(5, customer=5)) == ("resolved", False)


def test_an_open_ticket_becomes_waiting_after_the_owner_replies_but_never_resolved():
    assert decide(ticket("open", seen=1, changed=2), look(6, owner_last=True, customer=1)) == ("waiting", False)
    assert decide(ticket("waiting"), look(7, owner_last=True, customer=1)) == ("waiting", False)
    assert decide(ticket("resolved"), look(7, owner_last=True, customer=1)) == ("resolved", False)


def test_an_open_ticket_stays_open_when_the_owner_wrote_before_it_was_reopened_by_hand():
    assert decide(ticket("open", seen=1, changed=8), look(6, owner_last=True, customer=1)) == ("open", False)


def test_views_group_by_thread_skip_promotions_and_know_the_owner():
    rows = [message("t1", 1), message("t1", 2, sender=OWNER), message("t2", 3, labels=["CATEGORY_PROMOTIONS"]),
            message("t3", 4, sender=f"Me <{OWNER.upper()}>"), {"threadId": None}, "junk"]
    views = thread_views(rows, OWNER)
    assert set(views) == {"t1", "t3"}
    assert views["t1"].last_from_owner and views["t1"].last_customer_at == at(1) and views["t1"].subject == "Where is my order?"
    assert views["t3"].last_customer_at is None and decide(None, views["t3"]) is None


# -- sync, reopen, the share ---------------------------------------------------------------------------------------------

async def test_sync_makes_tickets_and_reads_gmail_only(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1), message("t2", 2), message("t2", 3, sender=OWNER), message("t3", 4, sender=OWNER)]
    out = await support_tickets.sync(runtime, agent.id)
    assert (out["created"], out["accounts"], out["error"]) == (2, 1, None)
    found = await tickets(sessions)
    assert set(found) == {"t1", "t2"}  # t3 has only the owner's own mail
    assert (found["t1"].status, found["t2"].status) == ("review", "review")
    assert {e["slug"] for e in mail.executes} <= {"GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS"}  # no write, no label, no archive


async def test_a_customer_reply_reopens_a_resolved_ticket_and_a_later_sync_leaves_it_open(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    ticket_id = (await tickets(sessions))["t1"].id
    done = await support_tickets.set_status(runtime, agent.id, ticket_id, "resolved", "Sent the tracking link.")
    assert done["status"] == "resolved"
    # the same mail again: still resolved
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].status == "resolved"
    # a new customer message after the resolve
    mail.rows = [message("t1", 1), message("t1", 5, subject="Re: Where is my order?")]
    out = await support_tickets.sync(runtime, agent.id)
    row = (await tickets(sessions))["t1"]
    assert out["reopened"] == 1 and row.status == "open" and row.reopened_count == 1 and row.resolved_at is None
    assert row.summary == "Sent the tracking link."  # the earlier summary is kept as history
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].reopened_count == 1


async def test_a_waiting_ticket_reopens_on_a_customer_reply(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1), message("t1", 2, sender=OWNER)]
    await support_tickets.sync(runtime, agent.id)
    await support_tickets.set_status(runtime, agent.id, (await tickets(sessions))["t1"].id, "waiting", None)
    assert (await tickets(sessions))["t1"].status == "waiting"
    mail.rows += [message("t1", 6)]
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].status == "open"


async def test_only_threads_inside_the_share_become_tickets_and_are_listed(world, mail, sessions):
    runtime, engine, agent = world
    r = rule(50)
    inside, outside = thread_in(r), thread_in(r, False)
    mail.rows = [message(inside, 1), message(outside, 2)]
    await grant(sessions, agent, {"gmail": {ACCOUNT: entry(50)}})
    await support_tickets.sync(runtime, agent.id)
    assert set(await tickets(sessions)) == {inside}
    listed = await support_tickets.list_tickets(runtime, agent.id)
    assert [t["thread_id"] for t in listed["tickets"]] == [inside] and listed["counts"]["review"] == 1 and listed["counts"]["open"] == 0


async def test_lowering_the_share_hides_tickets_at_once_and_a_damaged_rule_hides_all(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    ids = [f"th{n}" for n in range(30)]
    mail.rows = [message(t, 1) for t in ids]
    await support_tickets.sync(runtime, agent.id)
    assert len((await support_tickets.list_tickets(runtime, agent.id))["tickets"]) == 30
    await grant(sessions, agent, {"gmail": {ACCOUNT: entry(30)}})
    shown = [t["thread_id"] for t in (await support_tickets.list_tickets(runtime, agent.id))["tickets"]]
    assert 0 < len(shown) < 30 and all(gmail_share.in_share(rule(30), t) for t in shown)
    hidden = next(t for t in ids if t not in shown)
    row = (await tickets(sessions))[hidden]
    assert await support_tickets.set_status(runtime, agent.id, row.id, "waiting", None) is None  # not changeable either
    assert await support_tickets.open_chat(runtime, agent.id, row.id) is None
    await grant(sessions, agent, {"gmail": {ACCOUNT: {"percent": 0}}})
    assert (await support_tickets.list_tickets(runtime, agent.id))["tickets"] == []


async def test_a_deselected_account_hides_its_tickets(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    await grant(sessions, agent, {}, accounts=("ca_other",))
    assert (await support_tickets.list_tickets(runtime, agent.id))["tickets"] == []


async def test_sync_without_gmail_says_so(world, mail, sessions):
    runtime, engine, agent = world
    out = await support_tickets.sync(runtime, agent.id)
    assert out["error"] == "no_gmail" and out["created"] == 0


async def test_another_owners_agent_is_not_found(world, mail, sessions):
    runtime, engine, agent = world
    assert await support_tickets.list_tickets(runtime, 987654) is None
    assert await support_tickets.sync(runtime, 987654) is None


# -- closing: the owner's summary and the agent's tool ---------------------------------------------------------------------

async def test_the_owner_needs_a_summary_to_resolve_and_secrets_are_removed(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    row = (await tickets(sessions))["t1"]
    refused = await support_tickets.set_status(runtime, agent.id, row.id, "resolved", "  ")
    assert refused["code"] == "summary_required" and (await tickets(sessions))["t1"].status == "review"
    assert (await support_tickets.set_status(runtime, agent.id, row.id, "bogus", None))["code"] == "bad_status"
    done = await support_tickets.set_status(runtime, agent.id, row.id, "resolved", "Refunded. key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789")
    assert done["status"] == "resolved" and done["summary_by"] == "owner" and done["resolved_at"]
    assert "abcdefghijklmnop" not in done["summary"]
    assert mail.executes == [] or {e["slug"] for e in mail.executes} <= {"GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS"}


async def close_tool(sessions, owner, agent, arguments, shares, *, context=True):
    tool = composio_tools.BY_NAME[composio_tools.TICKET_CLOSE]
    sent, _ = composio_tools.clean_arguments(tool, arguments)
    async with sessions() as db:
        return await composio_service.run_tool(
            db, owner, lambda key: composio_bridge.make_client(key), tool, sent, None, account_id=ACCOUNT,
            allowed_account_ids=[ACCOUNT], shares=shares, mark_context={"agent_id": agent.id, "turn_id": 1, "run_id": None} if context else None)


async def test_the_agent_closes_a_ticket_with_its_summary_and_gmail_is_never_called(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    before = len(mail.executes)
    out = await close_tool(sessions, owner, agent, {"thread_id": "t1", "summary": "Asked about an order; sent the link; done."}, {})
    assert out == {"closed": True, "thread_id": "t1", "status": "resolved"}
    row = (await tickets(sessions))["t1"]
    assert (row.status, row.summary_by, row.summary) == ("resolved", "agent", "Asked about an order; sent the link; done.")
    assert len(mail.executes) == before  # a local record only


async def test_the_close_tool_is_refused_outside_the_share_without_writing(world, mail, sessions, owner):
    runtime, engine, agent = world
    shares = {"gmail": {ACCOUNT: entry(5)}}
    await grant(sessions, agent, shares)
    out = thread_in(rule(5), False)
    answer = await close_tool(sessions, owner, agent, {"thread_id": out, "summary": "x"}, shares)
    assert answer["code"] == "outside_share" and await tickets(sessions) == {}
    damaged = await close_tool(sessions, owner, agent, {"thread_id": "t1", "summary": "x"}, {"gmail": {ACCOUNT: {"percent": 0}}})
    assert damaged["code"] == "share_invalid" and await tickets(sessions) == {}


async def test_the_close_tool_needs_a_turn_and_a_summary(world, mail, sessions, owner):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    assert (await close_tool(sessions, owner, agent, {"thread_id": "t1", "summary": "ok"}, {}, context=False))["code"] == "not_allowed"
    assert (await close_tool(sessions, owner, agent, {"thread_id": "t1", "summary": "   "}, {}))["code"] == "bad_arguments"
    assert await tickets(sessions) == {}


def test_the_close_tool_is_a_local_read_level_tool():
    tool = composio_tools.BY_NAME[composio_tools.TICKET_CLOSE]
    assert tool.kind == "read" and tool.app == "gmail" and tool.special == "ticket_close"
    from app.services import page_connectors
    assert "ticket_close" in page_connectors._NOT_FOR_PAGES


# -- the chat about one ticket ---------------------------------------------------------------------------------------------

async def test_a_ticket_chat_is_created_once_scoped_to_the_thread_and_reused(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    row = (await tickets(sessions))["t1"]
    sent = []

    async def send(thread_id, prompt, **kwargs):
        sent.append((thread_id, prompt, kwargs))

    first = await support_tickets.open_chat(runtime, agent.id, row.id, send_turn=send)
    assert first["created"] is True and first["started"] is True
    async with sessions() as db:
        thread = await db.get(Thread, first["thread_id"])
    assert thread.agent_id == agent.id and "Ticket:" in thread.title
    assert (await tickets(sessions))["t1"].chat_thread_id == first["thread_id"]
    assert "t1" in sent[0][1] and "ONE support ticket" in sent[0][1] and sent[0][2]["configuration_allowed"] is False
    again = await support_tickets.open_chat(runtime, agent.id, row.id, send_turn=send)
    assert again == {"thread_id": first["thread_id"], "created": False, "started": False} and len(sent) == 1
    resolving = await support_tickets.open_chat(runtime, agent.id, row.id, resolve=True, send_turn=send)
    assert resolving["thread_id"] == first["thread_id"] and resolving["started"] and "support_ticket_close" in sent[1][1]
    assert "ONE support ticket" not in sent[1][1]  # the context is sent once, with the first message


async def test_a_failed_first_message_still_opens_the_chat(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    row = (await tickets(sessions))["t1"]

    async def broken(*args, **kwargs):
        raise RuntimeError("engine down")

    out = await support_tickets.open_chat(runtime, agent.id, row.id, send_turn=broken)
    assert out["created"] is True and out["started"] is False and out["thread_id"]


# -- junk: automated and bulk mail is never a ticket ---------------------------------------------------------------------

BANK = "HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>"


def test_the_bank_alert_is_skipped_and_a_normal_customer_message_is_not():
    assert support_tickets.skip_reason(message("b1", 1, sender=BANK)) == "automated_sender"
    assert support_tickets.skip_reason(message("c1", 1)) is None


@pytest.mark.parametrize("sender", ["noreply@shop.example", "No-Reply <no-reply@x.example>", "Shop Notifications <hello@shop.example>",
                                    "MAILER-DAEMON@googlemail.com", "notifications@github.com", "donotreply@bank.example"])
def test_automated_senders_are_skipped(sender):
    assert support_tickets.skip_reason(message("x", 1, sender=sender)) == "automated_sender"


@pytest.mark.parametrize("label", ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_UPDATES", "CATEGORY_FORUMS"])
def test_gmail_bulk_categories_are_skipped(label):
    assert support_tickets.skip_reason(message("x", 1, labels=[label])) == f"label:{label.lower()}"


def test_list_and_bulk_headers_are_skipped_when_exposed():
    base = message("x", 1)
    assert support_tickets.skip_reason({**base, "headers": {"List-Unsubscribe": "<mailto:u@x.example>"}}) == "list_header"
    assert support_tickets.skip_reason({**base, "headers": [{"name": "Precedence", "value": "bulk"}]}) == "precedence"
    assert support_tickets.skip_reason({**base, "headers": {"Auto-Submitted": "auto-generated"}}) == "auto_submitted"
    assert support_tickets.skip_reason({**base, "headers": {"Auto-Submitted": "no"}}) is None


def test_a_reply_thread_is_still_a_ticket_and_a_bank_alert_thread_is_not():
    rows = [message("t1", 1), message("t1", 2, sender=OWNER), message("t1", 3), message("b", 1, sender=BANK),
            message("b", 2, sender=OWNER)]
    views = thread_views(rows, OWNER)
    assert set(views) == {"t1", "b"}
    assert views["t1"].last_customer_at == at(3)
    assert decide(None, views["b"]) is None


async def test_an_ignored_ticket_stays_ignored_until_the_customer_replies(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1)]
    await support_tickets.sync(runtime, agent.id)
    ticket_id = (await tickets(sessions))["t1"].id
    done = await support_tickets.set_status(runtime, agent.id, ticket_id, "ignored", None)
    assert done["status"] == "ignored"
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].status == "ignored"
    listed = await support_tickets.list_tickets(runtime, agent.id)
    assert listed["counts"]["ignored"] == 1 and listed["counts"]["open"] == 0
    mail.rows = [message("t1", 1), message("t1", 9)]
    await support_tickets.sync(runtime, agent.id)
    assert (await tickets(sessions))["t1"].status == "review"  # a reply returns it to review, never straight to open


async def test_sync_creates_no_ticket_for_bank_alerts_and_cleanup_ignores_old_ones(world, mail, sessions):
    runtime, engine, agent = world
    await grant(sessions, agent, {})
    mail.rows = [message("t1", 1), message("b1", 2, sender=BANK)]
    await support_tickets.sync(runtime, agent.id)
    assert set(await tickets(sessions)) == {"t1"}
    async with sessions() as db:  # a noisy row made before the skip rules existed
        db.add(SupportTicket(owner_id=agent.owner_id, agent_id=agent.id, account_id=ACCOUNT, thread_id="old",
                             customer=BANK, status="open"))
        await db.commit()
    out = await support_tickets.cleanup(runtime, agent.id)
    assert out == {"ignored": 1}
    found = await tickets(sessions)
    assert (found["old"].status, found["t1"].status) == ("ignored", "review")
