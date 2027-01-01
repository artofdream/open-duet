"""MuAPI social tools: list accounts and posts, queue one future post, cancel it. Nothing publishes immediately."""

from datetime import datetime, timedelta, timezone

import pytest

from app.services import muapi_data_api as api
from tests.services.thread_harness import sessions, owner  # noqa: F401


def soon(**shift) -> str:
    return (datetime.now(timezone.utc) + timedelta(**shift)).strftime("%Y-%m-%dT%H:%M:%SZ")


class Fake(api.MuapiDataApi):
    def __init__(self, connected=True, queued=None, price=0.02):
        super().__init__("key")
        self.price = price
        self.calls = []
        self.connected = connected
        self.queued = queued if queued is not None else {"status": "scheduled", "id": 77, "platform": "instagram",
                                                         "scheduled_at": "2027-01-01T00:00:00+00:00"}

    async def _request(self, method, path, *, body=None, timeout=30.0, failed_result_ok=False, root=api.API_ROOT):
        self.calls.append((method, root, path, body))
        if path == "accounts":
            return [{"id": 2081, "platform": 3, "platform_name": "instagram", "account_name": "shop",
                     "platform_user_id": "secret-ish", "connected": self.connected, "connected_at": "x"}]
        if path.startswith("posts?"):
            return [{"id": 5, "account_id": 2081, "status": "scheduled", "caption": "c" * 500,
                     "media_url": "https://x.test/a.png", "scheduled_at": "t", "published_at": None,
                     "error_message": None, "publish_result": {"internal": 1}}]
        if path.startswith("models/"):
            if self.price == "error":
                raise api.MuapiError("muapi_http_404", "no", 404, not_run=True)
            return {"name": path.split("/")[1], "domain": "social", "cost": self.price}
        if method == "POST" and path == "publish":
            return self.queued
        if method == "DELETE":
            return {"message": "Deleted"}
        raise AssertionError(path)

    def posts_made(self):
        return [c for c in self.calls if c[0] == "POST"]


GOOD = {"account_id": 2081, "scheduled_at": "", "caption": "Hello", "media_url": "https://x.test/a.png"}


def args(**over):
    return {**GOOD, "scheduled_at": soon(days=2), **over}


async def test_accounts_list_hides_platform_user_id():
    result = await Fake().call_tool("muapi_social_accounts", {})
    assert result == {"accounts": [{"account_id": 2081, "network": "instagram", "name": "shop", "connected": True,
                                    "listed_price_usd": 0.02}]}


async def test_posts_list_is_trimmed_and_uses_social_root():
    fake = Fake()
    result = await fake.call_tool("muapi_social_posts", {"status": "scheduled", "limit": 5})
    post = result["posts"][0]
    assert post["post_id"] == 5 and len(post["caption"]) == 200 and "publish_result" not in post
    assert fake.calls[0][1] == api.SOCIAL_ROOT and "status=scheduled" in fake.calls[0][2]


async def test_schedule_queues_one_post_with_a_utc_time():
    fake = Fake()
    result = await fake.call_tool("muapi_social_schedule", args(scheduled_at=soon(days=2).replace("Z", "+00:00")))
    assert result["post_id"] == 77 and result["status"] == "scheduled" and result["listed_price_usd"] == 0.02
    (_, root, path, body), = fake.posts_made()
    assert (root, path) == (api.SOCIAL_ROOT, "publish")
    assert body["account_id"] == 2081 and body["scheduled_at"].endswith("Z") and "title" not in body


@pytest.mark.parametrize("when", [
    "", "tomorrow", "2030-01-01T00:00:00", "2020-01-01T00:00:00Z", soon(minutes=1), soon(days=400), 5, None,
])
async def test_schedule_refuses_a_missing_past_naive_or_too_far_time_without_any_request(when):
    fake = Fake()
    with pytest.raises(api.MuapiError) as err:
        await fake.call_tool("muapi_social_schedule", args(scheduled_at=when))
    assert err.value.not_run and fake.calls == []


@pytest.mark.parametrize("over", [
    {"account_id": 0}, {"account_id": True}, {"account_id": "2081"}, {"caption": "", "media_url": ""},
    {"media_url": "http://x.test/a.png"}, {"media_url": "https://user:pw@x.test/a.png"}, {"media_url": "javascript:1"},
    {"caption": "x" * 2201}, {"tags": ["a"] * 31}, {"tags": [3]},
])
async def test_schedule_refuses_bad_content_without_any_request(over):
    fake = Fake()
    with pytest.raises(api.MuapiError) as err:
        await fake.call_tool("muapi_social_schedule", args(**over))
    assert err.value.not_run and fake.calls == []


async def test_schedule_needs_a_connected_account_and_posts_nothing_otherwise():
    for fake, account in ((Fake(connected=False), 2081), (Fake(), 999)):
        with pytest.raises(api.MuapiError) as err:
            await fake.call_tool("muapi_social_schedule", args(account_id=account))
        assert err.value.code == "account_not_connected" and fake.posts_made() == []


async def test_schedule_without_confirmation_is_reported_as_unconfirmed_not_queued():
    for queued in ({"status": "published", "id": 1}, {"id": 1}, {}, []):
        with pytest.raises(api.MuapiError) as err:
            await Fake(queued=queued).call_tool("muapi_social_schedule", args())
        assert err.value.code == "invalid_submission" and not err.value.not_run


async def test_cancel_deletes_by_id_and_rejects_bad_ids():
    fake = Fake()
    result = await fake.call_tool("muapi_social_cancel", {"post_id": 77})
    assert result["deleted"] is True and fake.calls == [("DELETE", api.SOCIAL_ROOT, "posts/77", None)]
    for bad in (0, -1, True, "7", "7/../x", None):
        with pytest.raises(api.MuapiError):
            await Fake().call_tool("muapi_social_cancel", {"post_id": bad})


def test_posting_tools_are_registered_unguarded_and_marked_public():
    from app.services import spend
    assert {"muapi_social_accounts", "muapi_social_posts", "muapi_social_schedule", "muapi_social_cancel"} <= set(api.TOOL_BY_NAME)
    assert api.PUBLIC_POSTING_TOOLS == {"muapi_social_schedule", "muapi_social_cancel"}
    assert "immediately" in api.TOOL_BY_NAME["muapi_social_schedule"]["description"]
    assert not any(spend.is_guarded(api.TOOL_BY_NAME[n]["inputSchema"]) for n in api.PUBLIC_POSTING_TOOLS)


def test_request_refuses_a_foreign_root_or_path_escape():
    import asyncio
    real = api.MuapiDataApi("key")
    for kwargs, path in (({"root": "https://evil.test/social"}, "accounts"), ({"root": api.SOCIAL_ROOT}, "../api/v1/x")):
        with pytest.raises(api.MuapiError) as err:
            asyncio.run(real._request("GET", path, **kwargs))
        assert err.value.code == "unsafe_endpoint" and err.value.not_run


async def test_routine_ceiling_never_includes_posting_tools(sessions, owner):
    from app.db.models import Agent, MuapiToolGrant
    from app import community_mcp
    from app.services import routine_uninterrupted
    from tests.services.thread_harness import cleanup  # noqa: F401
    async with sessions() as db:
        agent = Agent(owner_id=owner, name="Poster")
        db.add(agent)
        await db.flush()
        for name in ("muapi_social_accounts", "muapi_social_schedule", "muapi_social_cancel"):
            schema = api.TOOL_BY_NAME[name]["inputSchema"]
            db.add(MuapiToolGrant(agent_id=agent.id, tool_name=name, schema_digest=community_mcp.digest(schema),
                                  description="d", input_schema=schema))
        await db.flush()
        ceiling = await routine_uninterrupted.snapshot(db, owner, agent.id)
        assert [item["tool_name"] for item in ceiling["muapi"]] == ["muapi_social_accounts"]
        await db.rollback()


def test_the_approval_card_names_account_time_and_text():
    from app.services.community_mcp_bridge import CommunityMcpBridge
    bridge = CommunityMcpBridge.__new__(CommunityMcpBridge)
    bridge.broker_aliases = set()
    bridge.aliases = {"a": {"kind": "muapi", "remote_name": "muapi_social_schedule"},
                      "b": {"kind": "muapi", "remote_name": "muapi_social_cancel"}}
    card = bridge.approval_summary("a", {"account_id": 2081, "scheduled_at": "2026-12-05T09:00:00Z", "caption": "Big sale"})
    assert "PUBLIC" in card and "listed price about $0.0" in card and "2081" in card and "2026-12-05T09:00:00Z" in card and "Big sale" in card
    assert "post 7" in bridge.approval_summary("b", {"post_id": 7})


@pytest.fixture(autouse=True)
def fresh_price_cache():
    api._listed.clear()
    api._account_network.clear()


async def test_the_price_comes_from_the_catalog_and_a_failure_never_blocks_the_tool():
    result = await Fake(price=0.05).call_tool("muapi_social_accounts", {})
    assert result["accounts"][0]["listed_price_usd"] == 0.05
    api._listed.clear()
    result = await Fake(price="error").call_tool("muapi_social_accounts", {})
    assert result["accounts"][0]["listed_price_usd"] is None
    api._listed.clear()
    scheduled = await Fake(price="error").call_tool("muapi_social_schedule", args())
    assert scheduled["status"] == "scheduled" and scheduled["listed_price_usd"] is None


async def test_the_price_is_fetched_once_per_network_not_per_call():
    fake = Fake()
    await fake.call_tool("muapi_social_accounts", {})
    await fake.call_tool("muapi_social_accounts", {})
    assert [c for c in fake.calls if c[2].startswith("models/")] == [("GET", api.API_ROOT, "models/instagram-publish", None)]


def test_the_card_text_says_the_price_is_listed_and_falls_back_to_the_default():
    assert api.listed_price_note(2081) == "listed price about $0.02"
    api._account_network[7] = "youtube"
    api._listed["youtube"] = (0.0, 0.01)
    assert api.listed_price_note(7) == "listed price about $0.01"
    assert api.listed_price_note("x") == "listed price about $0.02"


async def test_an_ai_generated_post_is_sent_marked_and_others_are_unchanged():
    for value, sent in ((True, True), (False, None), (None, None)):
        fake = Fake()
        await fake.call_tool("muapi_social_schedule", args(**({} if value is None else {"ai_generated": value})))
        body = next(c for c in fake.calls if c[2] == "publish")
        assert f"'{api.AI_LABEL_FIELD}': True" in repr(body) if sent else api.AI_LABEL_FIELD not in repr(body)
    with pytest.raises(api.MuapiError):
        await Fake().call_tool("muapi_social_schedule", args(ai_generated="yes"))
