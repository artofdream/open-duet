"""Owner-side routes behind the Social posts card: list accounts and posts, cancel a queued post."""

import httpx
import pytest
from fastapi import FastAPI

from app.db.session import get_db
from app.routers import muapi as router
from app.routers.integrations import _owner
from app.services import muapi_data_api as api
from app.services.local_access_policy import require_local_access


@pytest.fixture
def client(monkeypatch):
    app = FastAPI()
    app.include_router(router.router)
    app.dependency_overrides[require_local_access] = lambda: None
    app.dependency_overrides[_owner] = lambda: None

    async def no_db():
        yield None
    app.dependency_overrides[get_db] = no_db
    state = {"key": "k", "calls": []}

    async def key(db):
        return state["key"]

    async def social(self, tool, arguments):
        state["calls"].append((tool, arguments))
        if state.get("fail"):
            raise api.MuapiError("muapi_http_404", "MuAPI rejected the request.", 404, not_run=True)
        return {"ok": tool}
    monkeypatch.setattr(router, "_api_key", key)
    monkeypatch.setattr(api.MuapiDataApi, "_social", social)
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")
    return http, state


async def test_lists_and_cancel_use_the_same_tools_an_agent_uses(client):
    http, state = client
    assert (await http.get("/integrations/muapi/social/accounts")).json() == {"ok": "muapi_social_accounts"}
    response = await http.get("/integrations/muapi/social/posts?status=scheduled")
    assert response.headers["cache-control"] == "no-store"
    assert (await http.delete("/integrations/muapi/social/posts/12")).json() == {"ok": "muapi_social_cancel"}
    assert state["calls"] == [("muapi_social_accounts", {}), ("muapi_social_posts", {"limit": 50, "status": "scheduled"}),
                              ("muapi_social_cancel", {"post_id": 12})]


async def test_no_key_means_409_and_nothing_is_called(client):
    http, state = client
    state["key"] = None
    for method, path in (("GET", "accounts"), ("GET", "posts"), ("DELETE", "posts/1")):
        assert (await http.request(method, "/integrations/muapi/social/" + path)).status_code == 409
    assert state["calls"] == []


async def test_a_muapi_refusal_is_returned_with_its_code(client):
    http, state = client
    state["fail"] = True
    response = await http.delete("/integrations/muapi/social/posts/3")
    assert response.status_code == 404 and response.json()["detail"]["error_code"] == "muapi_http_404"


async def test_the_owner_can_schedule_with_the_same_tool_and_unknown_fields_are_refused(client):
    http, state = client
    body = {"account_id": 5, "scheduled_at": "2030-01-01T09:00:00Z", "caption": "Hi", "media_url": "https://x.test/a.png"}
    assert (await http.post("/integrations/muapi/social/posts", json=body)).json() == {"ok": "muapi_social_schedule"}
    tool, args = state["calls"][-1]
    assert tool == "muapi_social_schedule" and args["account_id"] == 5 and args["tags"] == []
    for bad in ({**body, "extra": 1}, {**body, "account_id": 0}, {"caption": "no account"}):
        assert (await http.post("/integrations/muapi/social/posts", json=bad)).status_code == 422
    assert len(state["calls"]) == 1


async def test_scheduling_by_hand_needs_a_key(client):
    http, state = client
    state["key"] = None
    body = {"account_id": 5, "scheduled_at": "2030-01-01T09:00:00Z", "caption": "Hi"}
    assert (await http.post("/integrations/muapi/social/posts", json=body)).status_code == 409 and state["calls"] == []
