import httpx
import pytest
from fastapi import FastAPI

from app.core.config import settings
from app.routers.profile import router as profile_router
from app.services import user_profile
from app.desktop import account, profile as desktop_profile
from unittest.mock import AsyncMock
from app.routers.threads import get_runtime
from app.routers.usage import router as usage_router
from tests.services.thread_harness import cleanup, cli, owner, rt, sessions  # noqa: F401


@pytest.fixture(autouse=True)
def local_enabled(monkeypatch, tmp_path):
    monkeypatch.setattr(user_profile, "profile_file_path", lambda: tmp_path / "profile.json")
    monkeypatch.setattr(settings, "LOCAL_EXECUTION_ENABLED", True)
    monkeypatch.setattr(settings, "LOCAL_ALLOWED_HOSTS", "localhost,127.0.0.1,[::1]")


@pytest.fixture
async def api(rt):
    app = FastAPI()
    app.include_router(usage_router, prefix="/api/v1")
    app.include_router(profile_router, prefix="/api/v1")
    app.dependency_overrides[get_runtime] = lambda: rt
    transport = httpx.ASGITransport(app, client=("127.0.0.1", 50000))
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
        yield client


@pytest.mark.asyncio
async def test_profile_read_and_update(api):
    # Initial read
    res = await api.get("/api/v1/profile")
    assert res.status_code == 200
    data = res.json()
    assert "name" in data
    assert "avatar_url" in data

    # Update profile
    put = await api.put("/api/v1/profile", json={"name": "Alice Developer", "bio": "AI Engineer"})
    assert put.status_code == 200
    updated = put.json()
    assert updated["ok"] is True
    assert updated["name"] == "Alice Developer"
    assert updated["bio"] == "AI Engineer"

    # Re-read to confirm persistence
    re_read = await api.get("/api/v1/profile")
    assert re_read.status_code == 200
    re_data = re_read.json()
    assert re_data["name"] == "Alice Developer"
    assert re_data["bio"] == "AI Engineer"


@pytest.mark.asyncio
async def test_profile_avatar_preserve_remove_and_size_limit(api):
    avatar = "data:image/webp;base64," + ("A" * 700_000)
    saved = await api.put("/api/v1/profile", json={"avatar_url": avatar})
    assert saved.status_code == 200
    assert saved.json()["avatar_url"] == avatar

    # Partial update preserves saved avatar
    renamed = await api.put("/api/v1/profile", json={"name": "Alice"})
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Alice"
    assert renamed.json()["avatar_url"] == avatar

    # Explicit null clears saved avatar
    removed = await api.put("/api/v1/profile", json={"avatar_url": None})
    assert removed.status_code == 200
    assert removed.json()["avatar_url"] is None

    # Oversized data URL is rejected by schema validation
    oversized = await api.put("/api/v1/profile", json={"avatar_url": "data:image/png;base64," + ("A" * 1_000_000)})
    assert oversized.status_code == 422


@pytest.mark.asyncio
async def test_desktop_profile_uses_account_before_local_identity(api, monkeypatch):
    manager = AsyncMock()
    manager.status.return_value = {
        "signed_in": True, "email": "alice@example.test", "name": "Alice", "avatar_url": "/avatar",
    }
    monkeypatch.setattr(desktop_profile, "active", lambda: True)
    monkeypatch.setattr(account, "get_manager", lambda: manager)
    monkeypatch.setattr(user_profile, "detect_system_identity", lambda: pytest.fail("unexpected Git lookup"))
    initial = (await api.get("/api/v1/profile")).json()
    assert initial["name"] == "Alice"
    assert initial["avatar_url"] == "/avatar"
    assert initial["signed_in"] is True
    updated = (await api.put("/api/v1/profile", json={"name": "My alias"})).json()
    assert updated["name"] == "My alias"
    assert updated["email"] == initial["email"]
    assert updated["signed_in"] is True


@pytest.mark.asyncio
async def test_usage_annual(api):
    res = await api.get("/api/v1/usage/annual?days=365")
    assert res.status_code == 200
    data = res.json()
    assert "days" in data
    assert len(data["days"]) > 300
    assert "tokens" in data
    assert "messages" in data
    assert "models" in data
    assert "providers" in data
    assert "teammates" in data
