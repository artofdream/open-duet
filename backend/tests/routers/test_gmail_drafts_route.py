"""POST /api/v1/agents/{id}/gmail-drafts: the owner's click on the "Allow drafts" card raises THIS agent's Gmail level to write and
nothing else (never another app, another agent, the accounts or the shares), for admins only, recorded in the agent's history."""
import pytest

from tests.routers.test_agents_api import agent_cleanup, local_enabled  # noqa: F401
from tests.routers.test_agents_manage_api import admin, app_as, made, phone  # noqa: F401
from tests.routers.test_engines_api import api  # noqa: F401
from tests.services.thread_harness import cleanup, cli, owner, rt, sessions  # noqa: F401


async def with_scopes(client, scopes, **body):
    agent = await made(client, **body)
    response = await client.patch(f"/api/v1/agents/{agent['id']}", json={"connector_scopes": scopes})
    assert response.status_code == 200, response.text
    return agent


async def test_the_click_raises_only_the_gmail_level_of_this_agent(admin):
    mine = await with_scopes(admin, {"gmail": "read", "github": "read"})
    other = await with_scopes(admin, {"gmail": "read"})
    done = await admin.post(f"/api/v1/agents/{mine['id']}/gmail-drafts")
    assert done.status_code == 200, done.text
    assert done.json()["connector_scopes"] == {"gmail": "write", "github": "read"}
    assert (await admin.get(f"/api/v1/agents/{other['id']}")).json()["connector_scopes"] == {"gmail": "read"}
    revisions = (await admin.get(f"/api/v1/agents/{mine['id']}/revisions")).json()
    assert revisions[0]["source"] == "chat" and "connector_scopes" in revisions[0]["changed_fields"]


async def test_the_labels_level_is_raised_and_write_stays_write(admin):
    agent = await with_scopes(admin, {"gmail": "labels"})
    assert (await admin.post(f"/api/v1/agents/{agent['id']}/gmail-drafts")).json()["connector_scopes"] == {"gmail": "write"}
    assert (await admin.post(f"/api/v1/agents/{agent['id']}/gmail-drafts")).json()["connector_scopes"] == {"gmail": "write"}


async def test_an_agent_without_gmail_is_never_granted_it_here(admin):
    agent = await with_scopes(admin, {"github": "read"})
    response = await admin.post(f"/api/v1/agents/{agent['id']}/gmail-drafts")
    assert response.status_code == 422 and response.json()["detail"]["error_code"] == "gmail_not_allowed"
    assert (await admin.get(f"/api/v1/agents/{agent['id']}")).json()["connector_scopes"] == {"github": "read"}
    bare = await made(admin)
    assert (await admin.post(f"/api/v1/agents/{bare['id']}/gmail-drafts")).status_code == 422


async def test_a_phone_without_admin_access_cannot_use_it_and_an_unknown_agent_is_404(admin, phone):
    agent = await with_scopes(admin, {"gmail": "read"})
    refused = await phone.post(f"/api/v1/agents/{agent['id']}/gmail-drafts")
    assert refused.status_code == 403
    assert (await admin.get(f"/api/v1/agents/{agent['id']}")).json()["connector_scopes"] == {"gmail": "read"}
    assert (await admin.post("/api/v1/agents/999999/gmail-drafts")).status_code == 404
