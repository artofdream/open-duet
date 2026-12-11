from fastapi import FastAPI
import httpx
import pytest

from app.desktop.profile import DesktopProfile
import app.desktop.profile as prof
from app.routers import browser_viewer
from app.routers.computers import get_runtime
from app.services.local_access_policy import require_local_access
from tests.services.thread_harness import cleanup, owner, rt, sessions  # noqa: F401


def app_for(rt):
    app = FastAPI()
    app.include_router(browser_viewer.router, prefix="/api/v1")
    app.dependency_overrides[require_local_access] = lambda: None
    app.dependency_overrides[get_runtime] = lambda: rt  # the test's own database, not the app's shared pool, which is tied to another test's event loop
    return app


@pytest.mark.asyncio
async def test_browser_start_requires_agent(tmp_path, monkeypatch, rt):
    test_profile = DesktopProfile(data_dir=tmp_path, origin="http://127.0.0.1", encryption_key="k" * 32)
    monkeypatch.setattr(prof, "current", lambda: test_profile)
    monkeypatch.setattr(browser_viewer, "local_browser_enabled", lambda: True)

    transport = httpx.ASGITransport(app=app_for(rt))
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        response = await client.post("/api/v1/agents/999999/browser/start", json={"url": "about:blank"})
        assert response.status_code == 404
        assert response.json()["detail"] == "Agent not found"
