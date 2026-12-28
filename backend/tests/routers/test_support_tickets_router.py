"""/api/v1/agents/{id}/tickets: owner-scoped, exact shape, errors with codes. The rules themselves are tested in
tests/services/test_support_tickets.py."""
import pytest
from fastapi import FastAPI

from app.db.models import SupportTicket
from app.routers.agents import get_runtime as agents_runtime
from app.routers.agents import router as agents_router
from app.services import agent_store
from app.routers.support_tickets import router as tickets_router
from tests.routers.test_agents_api import agent_cleanup, client_for, local_enabled  # noqa: F401
from tests.routers.test_agents_manage_api import made
from tests.services.thread_harness import cleanup, cli, owner, rt, sessions  # noqa: F401

SHAPE = {"id", "agent_id", "account_id", "thread_id", "subject", "customer", "status", "summary", "summary_by",
         "last_message_at", "last_customer_at", "status_changed_at", "resolved_at", "reopened_count", "chat_thread_id",
         "priority", "priority_reason", "priority_at", "priority_stale"}


@pytest.fixture
async def client(rt, cli):
    app = FastAPI()
    app.include_router(agents_router, prefix="/api/v1")
    app.include_router(tickets_router, prefix="/api/v1")
    app.dependency_overrides[agents_runtime] = lambda: rt
    async with client_for(app) as client:
        yield client


async def seed(sessions, agent_id, owner, thread="t1", status="open"):
    async with sessions() as db:
        row = SupportTicket(owner_id=owner, agent_id=agent_id, account_id="ca_g", thread_id=thread, status=status, subject="Hello")
        db.add(row)
        await db.commit()
        return row.id


async def give_gmail(sessions, agent_id):
    async with sessions() as db:
        await agent_store.update_agent(db, agent_id, connector_scopes={"gmail": "read"},
                                       connector_account_scopes={"gmail": ["ca_g"]})


async def test_an_empty_list_has_the_exact_shape(client):
    agent = await made(client)
    response = await client.get(f"/api/v1/agents/{agent['id']}/tickets")
    assert response.status_code == 200
    assert response.json() == {"agent_id": agent["id"], "counts": {"review": 0, "open": 0, "attention": 0, "waiting": 0, "resolved": 0, "ignored": 0, "skipped": 0}, "tickets": []}


async def test_unknown_agent_and_ticket_are_404(client):
    assert (await client.get("/api/v1/agents/987654/tickets")).status_code == 404
    assert (await client.post("/api/v1/agents/987654/tickets/sync")).status_code == 404
    agent = await made(client)
    base = f"/api/v1/agents/{agent['id']}/tickets/12345"
    assert (await client.put(base + "/status", json={"status": "waiting"})).status_code == 404
    assert (await client.post(base + "/chat")).status_code == 404
    assert (await client.post(base + "/resolve")).status_code == 404


async def test_list_filter_status_change_and_the_summary_rule(client, sessions, owner):
    agent = await made(client)
    await give_gmail(sessions, agent["id"])
    first = await seed(sessions, agent["id"], owner, "t1")
    await seed(sessions, agent["id"], owner, "t2", "waiting")
    listed = (await client.get(f"/api/v1/agents/{agent['id']}/tickets")).json()
    assert listed["counts"] == {"review": 0, "open": 1, "attention": 0, "waiting": 1, "resolved": 0, "ignored": 0, "skipped": 0} and set(listed["tickets"][0]) == SHAPE
    only = (await client.get(f"/api/v1/agents/{agent['id']}/tickets?status=waiting")).json()
    assert [t["thread_id"] for t in only["tickets"]] == ["t2"]
    assert (await client.get(f"/api/v1/agents/{agent['id']}/tickets?status=nope")).status_code == 422
    url = f"/api/v1/agents/{agent['id']}/tickets/{first}/status"
    refused = await client.put(url, json={"status": "resolved"})
    assert refused.status_code == 422 and refused.json()["detail"]["error_code"] == "summary_required"
    done = await client.put(url, json={"status": "resolved", "summary": "Fixed."})
    assert done.status_code == 200 and done.json()["status"] == "resolved" and done.json()["summary"] == "Fixed."
    back = await client.put(url, json={"status": "open"})
    assert back.json()["status"] == "open" and back.json()["resolved_at"] is None


async def test_a_ticket_outside_the_gmail_grant_is_not_found(client, sessions, owner):
    agent = await made(client)  # no Gmail grant at all
    ticket = await seed(sessions, agent["id"], owner)
    assert (await client.get(f"/api/v1/agents/{agent['id']}/tickets")).json()["tickets"] == []
    assert (await client.put(f"/api/v1/agents/{agent['id']}/tickets/{ticket}/status", json={"status": "waiting"})).status_code == 404


async def test_ignore_a_ticket_and_clean_up_route(client, sessions, owner):
    agent = await made(client)
    await give_gmail(sessions, agent["id"])
    first = await seed(sessions, agent["id"], owner, "t1")
    base = f"/api/v1/agents/{agent['id']}/tickets"
    shown = await client.put(f"{base}/{first}/status", json={"status": "ignored"})
    assert shown.status_code == 200 and shown.json()["status"] == "ignored"
    assert (await client.get(base, params={"status": "ignored"})).json()["counts"]["ignored"] == 1
    assert (await client.post(f"{base}/cleanup")).json() == {"ignored": 0}


async def test_attention_is_a_status_and_merge_duplicates_is_owner_scoped(client, sessions, owner):
    agent = await made(client)
    await give_gmail(sessions, agent["id"])
    row = await seed(sessions, agent["id"], owner, "t1", "attention")
    listed = (await client.get(f"/api/v1/agents/{agent['id']}/tickets", params={"status": "attention"})).json()
    assert listed["counts"]["attention"] == 1 and [t["id"] for t in listed["tickets"]] == [row]
    moved = await client.put(f"/api/v1/agents/{agent['id']}/tickets/{row}/status", json={"status": "open"})
    assert moved.status_code == 200 and moved.json()["status"] == "open"
    assert (await client.post(f"/api/v1/agents/{agent['id']}/tickets/merge-duplicates")).json() == {"merged": 0}
    assert (await client.post("/api/v1/agents/999999/tickets/merge-duplicates")).status_code == 404


async def test_chat_receipts_and_undo_routes(client, sessions, owner, rt):
    from app.services import support_settings, support_ticket_receipts

    assert (await client.post("/api/v1/agents/987654/tickets/chat", json={"message": "hi"})).status_code == 404
    assert (await client.get("/api/v1/agents/987654/tickets/receipts")).status_code == 404
    assert (await client.post("/api/v1/agents/987654/tickets/receipts/x/undo")).status_code == 404
    agent = await made(client)
    base = f"/api/v1/agents/{agent['id']}/tickets"
    assert (await client.post(base + "/chat", json={"message": ""})).status_code == 422
    assert (await client.post(base + "/chat", json={"message": "hi", "ticket_id": 999999})).status_code == 404   # no such ticket
    assert (await client.post(base + "/chat", json={"message": "hi", "ticket_id": 0})).status_code == 422
    assert (await client.get(base + "/receipts")).json() == {"receipts": []}
    missing = await client.post(base + "/receipts/nope/undo")
    assert missing.status_code == 422 and (missing.json()["detail"]["error_code"] in ("not_allowed", "receipt_not_found"))
    await give_gmail(sessions, agent["id"])
    assert (await client.post(base + "/receipts/nope/undo")).json()["detail"]["error_code"] == "receipt_not_found"
    ticket_id = await seed(sessions, agent["id"], owner)
    rid = support_ticket_receipts.add(agent["id"], {"at": "2026-01-01T00:00:00+00:00", "by": "agent", "kind": "fields", "text": "1 ticket moved to open",
                                                    "undoable": True, "changes": [{"ticket_id": ticket_id, "old": {"status": "review"}, "new": {"status": "open"}}]})
    listed = (await client.get(base + "/receipts")).json()["receipts"]
    assert listed == [{"id": rid, "at": "2026-01-01T00:00:00+00:00", "by": "agent", "text": "1 ticket moved to open", "tickets": 1, "undoable": True, "undone": False, "kind": "fields", "ticket_ids": [ticket_id]}]
    assert support_settings.load(agent["id"])["chat_thread_id"] is None


async def test_settings_show_the_new_defaults_and_the_auto_sync_route_validates_the_interval(client):
    agent = await made(client)
    base = f"/api/v1/agents/{agent['id']}/tickets"
    shown = (await client.get(f"{base}/settings")).json()
    assert shown["auto_sort"] is True and shown["auto_sync"] == 0 and shown["next_sync_at"] is None and shown["auto_sort_cap"] == 200
    for minutes in (15, 30, 60, 240, 0):
        response = await client.put(f"{base}/auto-sync", json={"minutes": minutes})
        assert response.status_code == 200 and response.json()["auto_sync"] == minutes
    assert (await client.put(f"{base}/auto-sync", json={"minutes": 7})).status_code == 422
    assert (await client.put("/api/v1/agents/987654/tickets/auto-sync", json={"minutes": 15})).status_code == 404
    off = (await client.put(f"{base}/auto-sort", json={"enabled": False})).json()
    assert off["auto_sort"] is False
    assert (await client.put(f"{base}/auto-sync", json={"minutes": 30})).json()["auto_sort"] is False   # the explicit choice is kept


async def test_automatic_drafts_are_off_by_default_and_the_owner_switch_and_cap_are_validated(client):
    agent = await made(client)
    base = f"/api/v1/agents/{agent['id']}/tickets"
    shown = (await client.get(f"{base}/settings")).json()
    assert shown["auto_draft"] is False and shown["auto_draft_cap"] == 10 and shown["auto_draft_used"] == 0
    on = (await client.put(f"{base}/auto-draft", json={"enabled": True, "daily_cap": 3})).json()
    assert on["auto_draft"] is True and on["auto_draft_cap"] == 3
    assert (await client.put(f"{base}/auto-draft", json={"enabled": True, "daily_cap": 0})).status_code == 422
    assert (await client.put(f"{base}/auto-draft", json={"enabled": False})).json()["auto_draft"] is False
    assert (await client.put("/api/v1/agents/987654/tickets/auto-draft", json={"enabled": True})).status_code == 404


async def test_reference_sources_are_listed_with_the_settings_and_removed_by_an_admin_only(client, rt, cli):
    from app.services import support_settings
    agent = await made(client)
    base = f"/api/v1/agents/{agent['id']}/tickets"
    assert (await client.get(f"{base}/settings")).json()["reference_sources"] == []
    support_settings.add_reference(agent["id"], "acme/docs", "help")
    support_settings.add_reference(agent["id"], "acme/faq")
    assert [s["repo"] for s in (await client.get(f"{base}/settings")).json()["reference_sources"]] == ["acme/docs", "acme/faq"]
    assert (await client.delete(f"{base}/reference-sources", params={"repo": "nope/none"})).status_code == 404
    gone = await client.delete(f"{base}/reference-sources", params={"repo": "acme/docs", "path": "help"})
    assert gone.status_code == 200 and [s["repo"] for s in gone.json()["reference_sources"]] == ["acme/faq"]
    assert (await client.delete("/api/v1/agents/987654/tickets/reference-sources", params={"repo": "acme/faq"})).status_code == 404
    from fastapi import FastAPI
    from tests.routers.test_agents_manage_api import PHONE, AsPrincipal
    app = FastAPI()
    app.include_router(agents_router, prefix="/api/v1")
    app.include_router(tickets_router, prefix="/api/v1")
    app.dependency_overrides[agents_runtime] = lambda: rt
    app.add_middleware(AsPrincipal, principal=PHONE)
    async with client_for(app) as phone:
        denied = await phone.delete(f"{base}/reference-sources", params={"repo": "acme/faq"})
    assert denied.status_code == 403 and denied.json()["detail"]["error_code"] == "reference_sources_require_admin"
    assert [s["repo"] for s in support_settings.load(agent["id"])["reference_sources"]] == ["acme/faq"]
    from app.auth.policy import required_scope
    assert required_scope("DELETE", "/agents/12/tickets/reference-sources") == "admin"


async def test_reference_sources_can_be_added_by_an_admin_only_and_saved_answers_listed(client, rt, cli):
    from fastapi import FastAPI
    from app.auth.policy import required_scope
    from app.services import knowledge_base, support_settings
    from tests.routers.test_agents_manage_api import PHONE, AsPrincipal

    agent = await made(client)
    base = f"/api/v1/agents/{agent['id']}/tickets"
    added = await client.post(f"{base}/reference-sources", json={"repo": "https://github.com/acme/docs", "path": "help"})
    assert added.status_code == 200 and added.json()["reference_sources"][0]["repo"] == "acme/docs"
    twice = await client.post(f"{base}/reference-sources", json={"repo": "acme/docs", "path": "help"})
    assert twice.status_code == 422 and twice.json()["detail"]["error_code"] == "bad_source"
    assert (await client.post(f"{base}/reference-sources", json={"repo": "not a repo"})).status_code == 422
    assert (await client.post("/api/v1/agents/987654/tickets/reference-sources", json={"repo": "acme/faq"})).status_code == 404

    listed = (await client.get(f"{base}/reference-repositories")).json()
    assert listed["repositories"] == [] and "no GitHub access" in listed["error"]

    async with rt.session() as db:
        await knowledge_base.create(db, rt.owner_id, title="Refunds", body="No refunds.")
        await knowledge_base.create(db, rt.owner_id, title="Hidden", body="Other agents.", all_agents=False, agent_ids=[])
    assert (await client.get(f"{base}/saved-answers")).json() == {"saved_answers": ["Refunds"]}

    app = FastAPI()
    app.include_router(agents_router, prefix="/api/v1")
    app.include_router(tickets_router, prefix="/api/v1")
    app.dependency_overrides[agents_runtime] = lambda: rt
    app.add_middleware(AsPrincipal, principal=PHONE)
    async with client_for(app) as phone:
        assert (await phone.post(f"{base}/reference-sources", json={"repo": "acme/faq"})).status_code == 403
        assert (await phone.get(f"{base}/reference-repositories")).status_code == 403
    assert [s["repo"] for s in support_settings.load(agent["id"])["reference_sources"]] == ["acme/docs"]
    assert required_scope("POST", "/agents/12/tickets/reference-sources") == "admin"


async def test_repositories_are_read_page_by_page_with_the_agents_github_grant(client, rt, cli, monkeypatch):
    from app.db.models import Agent
    from app.services import composio_service

    agent = await made(client)
    async with rt.session() as db:
        row = await db.get(Agent, agent["id"])
        row.connector_scopes = {"github": "read"}
        row.connector_account_scopes = {"github": ["gh1"]}
        await db.commit()
    pages = []

    async def run_tool(db, owner_id, make_client, tool, arguments, alias, **more):
        assert more["account_id"] == "gh1" and tool.name == "github_list_my_repositories"
        pages.append(arguments["page"])
        count = 30 if arguments["page"] == 1 else 1
        return {"repositories": [{"full_name": f"acme/r{arguments['page']}-{n}"} for n in range(count)]}

    monkeypatch.setattr(composio_service, "run_tool", run_tool)
    listed = (await client.get(f"/api/v1/agents/{agent['id']}/tickets/reference-repositories")).json()
    assert pages == [1, 2] and len(listed["repositories"]) == 31 and listed["error"] is None


# -- suggested replies ---------------------------------------------------------------------------------------------------

SUGGESTION_SHAPE = {"state", "text", "sources", "gaps", "generated_at", "based_on_customer_at", "edits_count", "stale", "reason", "busy"}


async def test_the_suggestion_routes_start_once_read_dismiss_and_respect_the_setting(client, sessions, owner, rt, monkeypatch):
    from app.services import support_suggestions
    sent = []

    async def fake_send(thread_id, prompt, **kw):
        sent.append(kw)

    async def never_idle(rt_, thread_id):
        return None
    monkeypatch.setattr(rt, "send_turn", fake_send)
    monkeypatch.setattr(support_suggestions.support_tickets, "_wait_idle", never_idle)
    agent = await made(client)
    await give_gmail(sessions, agent["id"])
    ticket = await seed(sessions, agent["id"], owner, "t1")
    base = f"/api/v1/agents/{agent['id']}/tickets/{ticket}/suggestion"
    empty = await client.get(base)
    assert empty.status_code == 200 and set(empty.json()) == SUGGESTION_SHAPE and empty.json()["state"] == "none"
    started = await client.post(base)
    assert started.status_code == 200 and started.json()["state"] in ("working", "failed") and len(sent) == 1
    assert sent[0]["suggest_run"] == {"tickets": [ticket]} and sent[0]["no_approval_cards"] is True and sent[0]["tickets_only"] is True
    await support_suggestions.finished(agent["id"])
    support_suggestions.put(agent["id"], ticket, {"text": "Hello", "sources": [{"kind": "thread", "ref": "thread"}], "gaps": ["x"], "generated_at": "2026-01-01T00:00:00+00:00",
                                                  "based_on_customer_at": "2099-01-01T00:00:00+00:00", "state": "ready", "edits_count": 2})
    ready = (await client.post(base)).json()
    assert ready["state"] == "ready" and ready["text"] == "Hello" and ready["edits_count"] == 2 and len(sent) == 1   # idempotent: nothing new started
    assert (await client.get(base)).json()["sources"] == [{"kind": "thread", "ref": "thread"}]
    assert (await client.post(base + "/dismiss")).json()["state"] == "dismissed"
    off = await client.put(f"/api/v1/agents/{agent['id']}/tickets/suggest-replies", json={"mode": "off", "daily_cap": 7})
    assert off.json()["suggest_replies"] == "off" and off.json()["suggest_cap"] == 7 and off.json()["suggest_used"] == 1
    assert (await client.post(base)).json()["reason"] == "off"
    assert (await client.put(f"/api/v1/agents/{agent['id']}/tickets/suggest-replies", json={"mode": "sometimes"})).status_code == 422
    assert (await client.get(f"/api/v1/agents/{agent['id']}/tickets/settings")).json()["suggest_replies"] == "off"


async def test_the_suggestion_routes_404_for_unknown_agents_and_tickets_and_skip_tickets_that_need_nothing(client, sessions, owner, rt, monkeypatch):
    async def fake_send(thread_id, prompt, **kw):
        raise AssertionError("no run may start")
    monkeypatch.setattr(rt, "send_turn", fake_send)
    assert (await client.get("/api/v1/agents/987654/tickets/1/suggestion")).status_code == 404
    agent = await made(client)
    await give_gmail(sessions, agent["id"])
    for call in (client.get, client.post):
        assert (await call(f"/api/v1/agents/{agent['id']}/tickets/12345/suggestion")).status_code == 404
    assert (await client.post(f"/api/v1/agents/{agent['id']}/tickets/12345/suggestion/dismiss")).status_code == 404
    for status in ("waiting", "resolved", "ignored", "skipped", "review"):
        ticket = await seed(sessions, agent["id"], owner, "t-" + status, status)
        out = (await client.post(f"/api/v1/agents/{agent['id']}/tickets/{ticket}/suggestion")).json()
        assert out["state"] == "none" and out["reason"] == "not_eligible", status


async def test_every_ticket_start_route_says_so_when_the_engine_cannot_run_the_ticket_tools(client, sessions, owner, rt, monkeypatch):
    from app.services.provider_adapter import Capabilities

    agent = await made(client)
    await give_gmail(sessions, agent["id"])
    ticket = await seed(sessions, agent["id"], owner)
    adapter = rt.adapters[next(iter(rt.adapters))]
    monkeypatch.setattr(type(adapter), "capabilities", Capabilities(), raising=False)
    monkeypatch.setattr(type(adapter), "label", "Plain chat", raising=False)
    base = f"/api/v1/agents/{agent['id']}/tickets"
    for path, body in (("/sort", None), ("/chat", {"message": "hi"}), (f"/{ticket}/chat", None), (f"/{ticket}/resolve", None), (f"/{ticket}/suggestion", None)):
        response = await client.post(base + path, **({"json": body} if body else {}))
        assert response.status_code == 422, path
        detail = response.json()["detail"]
        assert detail["error_code"] == "tickets_engine_unsupported" and "Plain chat cannot run the support ticket tools" in detail["message"], path
