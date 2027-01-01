"""request_app_connection: any agent asks for an app from the chat; it records a card and connects nothing.

The tool rides the connected-apps server, so it is there for every person-started turn, with or
without an app granted and with or without a team."""
import pytest
from sqlalchemy import delete, select

from app import composio_tools
from app.db.models import Agent, Event
from app.db.models.user_credential import UserCredential
from app.services import agent_store, app_connection, composio_policy
from app.services.provider_adapter import TurnOutcome
from tests.services.test_composio_bridge import PlainEngine, ask, fake, one_turn, world  # noqa: F401
from tests.services.thread_harness import cleanup, owner, sessions, wait_until  # noqa: F401


def active(app, account_id):
    return {"id": account_id, "toolkit": {"slug": app}, "alias": None, "status": "ACTIVE", "user_id": "u1"}


async def no_grants(sessions, agent):
    async with sessions() as db:
        await agent_store.update_agent(db, agent.id, connector_scopes={}, connector_account_scopes={})


async def cards(sessions):
    async with sessions() as db:
        return [e.data for e in (await db.execute(select(Event).where(Event.type == app_connection.EVENT))).scalars()]


async def connect(world, args):
    seen = {}
    async def handler(ctx, sink, gate):
        seen["ctx"] = ctx
        seen["answer"] = await ask(ctx, gate, composio_tools.CONNECT, args)
        return TurnOutcome("succeeded", result="ok")
    await one_turn(world, handler)
    return seen


async def test_an_agent_with_no_apps_can_still_ask_for_one(world, fake, sessions):
    runtime, engine, agent = world
    await no_grants(sessions, agent)
    seen = await connect(world, {"app": "gmail", "reason": "Rank the support inbox"})
    assert seen["ctx"].composio_connect is True and seen["ctx"].composio_apps == {}
    assert "--connect" in seen["ctx"].composio_launch.args
    assert seen["answer"]["state"] == "needs_connection" and "End your turn" in seen["answer"]["next"]
    (card,) = await cards(sessions)
    assert card["app"] == "gmail" and card["agent_id"] == agent.id and card["reason"] == "Rank the support inbox"
    assert card["request_id"] == seen["answer"]["request_id"]
    assert fake.executes == []


async def test_without_a_key_it_says_needs_key(world, fake, sessions, owner):
    runtime, engine, agent = world
    await no_grants(sessions, agent)
    async with sessions() as db:
        await db.execute(delete(UserCredential).where(UserCredential.user_id == owner))
        await db.commit()
    seen = await connect(world, {"app": "gmail"})
    assert seen["answer"]["state"] == "needs_key" and "Never ask for a key" in seen["answer"]["next"]


async def test_connected_but_not_allowed_then_ready(world, fake, sessions):
    runtime, engine, agent = world
    fake.accounts.append(active("gmail", "ca_g"))
    seen = await connect(world, {"app": "gmail"})  # the agent only has github
    assert seen["answer"]["state"] == "needs_access" and "cannot grant yourself" in seen["answer"]["next"]
    async with sessions() as db:
        await agent_store.update_agent(db, agent.id, connector_scopes={"gmail": "read"}, connector_account_scopes={"gmail": ["ca_g"]})
    seen = await connect(world, {"app": "gmail"})
    assert seen["answer"]["state"] == "ready"


async def test_another_account_asks_for_a_new_sign_in_even_when_one_is_connected(world, fake, sessions):
    runtime, engine, agent = world
    fake.accounts.append(active("gmail", "ca_g"))
    async with sessions() as db:
        await agent_store.update_agent(db, agent.id, connector_scopes={"gmail": "read"}, connector_account_scopes={"gmail": ["ca_g"]})
    assert (await connect(world, {"app": "gmail"}))["answer"]["state"] == "ready"
    seen = await connect(world, {"app": "gmail", "another_account": True})
    assert seen["answer"]["state"] == "needs_connection"
    assert (await cards(sessions))[-1]["another_account"] is True


async def test_a_signed_in_account_the_agent_may_not_use_asks_for_allow_again(world, fake, sessions):
    runtime, engine, agent = world
    fake.accounts.append(active("gmail", "ca_g"))
    fake.accounts.append(active("gmail", "ca_second"))
    async with sessions() as db:
        await agent_store.update_agent(db, agent.id, connector_scopes={"gmail": "read"}, connector_account_scopes={"gmail": ["ca_g"]})
    seen = await connect(world, {"app": "gmail"})
    assert seen["answer"]["state"] == "needs_access"
    async with sessions() as db:
        await agent_store.update_agent(db, agent.id, connector_account_scopes={"gmail": ["ca_g", "ca_second"]})
    assert (await connect(world, {"app": "gmail"}))["answer"]["state"] == "ready"


async def test_a_failed_account_is_not_connected(world, fake, sessions):
    runtime, engine, agent = world
    fake.accounts.append({**active("gmail", "ca_g"), "status": "FAILED"})
    assert (await connect(world, {"app": "gmail"}))["answer"]["state"] == "needs_connection"


@pytest.mark.parametrize("args", [{"app": "../etc"}, {"app": 5}, {"app": "gmail", "token": "x"}, {"app": "gmail", "reason": "x" * 201}, {"app": "gmail", "another_account": "yes"}])
async def test_bad_arguments_are_refused_and_record_nothing(world, fake, sessions, args):
    seen = await connect(world, args)
    assert seen["answer"]["code"] in {"invalid_input", "unsupported_app"} and await cards(sessions) == []


async def test_an_engine_without_connected_apps_gets_no_server(world, fake, sessions):
    runtime, engine, agent = world
    runtime.adapters["claude"] = plain = PlainEngine()
    seen = {}
    async def handler(ctx, sink, gate):
        seen["launch"], seen["connect"] = ctx.composio_launch, ctx.composio_connect
        return TurnOutcome("succeeded", result="ok")
    plain.handler = handler
    thread = await runtime.create_thread(agent_id=agent.id)
    turn = await runtime.send_turn(thread.id, "go")
    await wait_until(lambda: turn.id not in runtime._runs)
    assert seen == {"launch": None, "connect": False}


def test_the_tool_list_and_note():
    assert [t["name"] for t in composio_tools.mcp_tools({}, connect=True)] == [composio_tools.CONNECT, composio_tools.SETTING]
    assert [t["name"] for t in composio_tools.mcp_tools({})] == ["list_accounts"]  # the old listing-only shape is unchanged
    assert composio_tools.CONNECT in [t["name"] for t in composio_tools.mcp_tools({"github": "read"}, connect=True)]
    assert composio_tools.CONNECT not in [t["name"] for t in composio_tools.mcp_tools({"github": "read"})]
    assert "request_app_connection" in composio_tools.tool_note({}, True) and composio_tools.tool_note({}) == ""
    assert composio_tools.tool_note({"github": "read"}, True).endswith(composio_tools.CONNECT_NOTE)


def test_policy_allows_the_request_even_with_no_apps_and_nothing_else():
    prefix = composio_policy.PREFIX
    assert composio_policy.automatic(prefix + composio_tools.CONNECT, "ask", {}) == ("allowed", "composio_connect_request")
    assert composio_policy.automatic(prefix + "github_get_authenticated_user", "ask", {}) == ("denied", "no_connected_apps")


def test_the_setting_tool_is_listed_only_for_a_person_chat_with_gmail_and_is_allowed_without_a_card():
    names = lambda levels, connect: [t["name"] for t in composio_tools.mcp_tools(levels, connect=connect)]
    assert composio_tools.SETTING in names({"gmail": "read"}, True)
    assert composio_tools.SETTING not in names({"gmail": "read"}, False)
    assert composio_tools.SETTING in names({"github": "read"}, True) and composio_tools.SETTING in names({}, True)  # for MuAPI
    assert composio_policy.automatic(composio_policy.PREFIX + composio_tools.SETTING, "ask", {}) == ("allowed", "composio_setting_request")


async def test_the_setting_request_records_a_card_only_for_gmail_agents_and_changes_nothing(world, fake, sessions):
    from app.services import setting_request
    runtime, engine, agent = world
    seen = {}
    async def handler(ctx, sink, gate):
        seen["none"] = await ask(ctx, gate, composio_tools.SETTING, {"setting": "history_learning"})
        seen["bad"] = await ask(ctx, gate, composio_tools.SETTING, {"setting": "approval_mode"})
        return TurnOutcome("succeeded", result="ok")
    await one_turn(world, handler)
    assert seen["none"]["state"] == "needs_access" and seen["bad"]["code"] == "unsupported_setting"
    async with sessions() as db:
        events = (await db.execute(select(Event).where(Event.type == setting_request.EVENT))).scalars().all()
    assert events == []  # no Gmail access: no card


async def test_asking_to_change_needs_the_person_even_when_reading_is_allowed(world, fake, sessions):
    runtime, engine, agent = world  # the agent may only read github
    fake.accounts.append(active("github", "ca_h"))
    async with sessions() as db:
        await agent_store.update_agent(db, agent.id, connector_scopes={"github": "read"}, connector_account_scopes={"github": ["ca_h"]})
    seen = await connect(world, {"app": "github", "level": "write"})
    assert seen["answer"]["state"] == "needs_access" and "make changes" in seen["answer"]["next"]
    (card,) = await cards(sessions)
    assert card["level"] == "write"
    async with sessions() as db:
        assert (await db.get(Agent, agent.id)).connector_scopes == {"github": "read"}  # asking grants nothing


async def test_any_agent_can_ask_for_muapi_and_the_card_grants_nothing(world, fake, sessions):
    from app.db.models import MuapiToolGrant
    from app.services import muapi_data_api, setting_request
    seen = {}
    async def handler(ctx, sink, gate):
        seen["card"] = await ask(ctx, gate, composio_tools.SETTING, {"setting": "muapi", "needs": ["posting", "media"]})
        seen["bad"] = await ask(ctx, gate, composio_tools.SETTING, {"setting": "muapi", "needs": ["everything"]})
        seen["stray"] = await ask(ctx, gate, composio_tools.SETTING, {"setting": "gmail_drafts", "needs": ["data"]})
        return TurnOutcome("succeeded", result="ok")
    await one_turn(world, handler)
    assert seen["card"]["state"] == "pending"
    assert seen["bad"]["code"] == seen["stray"]["code"] == "invalid_input"
    async with sessions() as db:
        (event,) = (await db.execute(select(Event).where(Event.type == setting_request.EVENT))).scalars().all()
        assert (await db.execute(select(MuapiToolGrant))).scalars().all() == []  # asking grants nothing
    data = event.data
    assert data["needs"] == ["media", "posting"] and data["needs_key"] is True
    assert data["tools"] == list(dict.fromkeys(muapi_data_api.TOOL_GROUPS["media"] + muapi_data_api.TOOL_GROUPS["posting"]))
    assert set(data["tools"]) <= set(muapi_data_api.TOOL_BY_NAME)
