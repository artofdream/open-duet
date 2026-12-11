"""Deleting an agent on a hosted server also deletes its Data workspace inside the account's sandbox."""

from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.services import agent_removal, data_remote, user_sandbox_service


class _Session:
    async def __aenter__(self):
        return object()

    async def __aexit__(self, *args):
        return False


RT = SimpleNamespace(session=lambda: _Session())


class _Client:
    def __init__(self, fail=False):
        self.deleted, self.fail = [], fail

    def for_agent(self, agent_id):
        client = self

        class _Db:
            async def delete_agent(self_inner):
                if client.fail:
                    raise RuntimeError("sandbox unreachable")
                client.deleted.append(agent_id)

        return _Db()


def hosted(monkeypatch, *, record=True, client=None, flag=True):
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", True)
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", flag)

    async def active(db, user_id):
        return SimpleNamespace(box_id="bx_1") if record else None

    monkeypatch.setattr(user_sandbox_service, "get_active_by_user_id", active)
    client = client or _Client()
    monkeypatch.setattr(data_remote, "get_client", lambda: client)
    return client


@pytest.mark.asyncio
async def test_hosted_delete_clears_the_data_in_the_sandbox(monkeypatch):
    client = hosted(monkeypatch)
    assert await agent_removal.clear_hosted_data(RT, 7) is True
    assert client.deleted == [7]


@pytest.mark.asyncio
async def test_no_sandbox_means_nothing_to_clear_and_no_sandbox_is_started(monkeypatch):
    client = hosted(monkeypatch, record=False)
    assert await agent_removal.clear_hosted_data(RT, 7) is False
    assert client.deleted == []


@pytest.mark.asyncio
async def test_an_unreachable_sandbox_never_blocks_the_delete(monkeypatch):
    hosted(monkeypatch, client=_Client(fail=True))
    assert await agent_removal.clear_hosted_data(RT, 7) is False


@pytest.mark.asyncio
async def test_not_hosted_or_flag_off_does_nothing(monkeypatch):
    client = hosted(monkeypatch, flag=False)
    assert await agent_removal.clear_hosted_data(RT, 7) is False
    monkeypatch.setattr(settings, "HOST_EXECUTION_DISABLED", False)
    monkeypatch.setattr(settings, "HOSTED_DATA_VIA_BOAT", True)
    assert await agent_removal.clear_hosted_data(RT, 7) is False
    assert client.deleted == []
