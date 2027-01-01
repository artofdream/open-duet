"""The phone's dictation route: chat scope, consent required, nothing stored."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.auth import policy
from app.routers import attachments as router_module
from app.services import audio_ingestion
from app.services.local_access_policy import require_local_access


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router_module.router, prefix="/api/v1")
    app.dependency_overrides[require_local_access] = lambda: None
    return TestClient(app)


def post(client, **data):
    return client.post("/api/v1/threads/audio/transcribe", files={"file": ("dictation.m4a", b"abc", "audio/mp4")}, data=data)


def test_chat_scope_reaches_dictation_but_not_the_model_routes():
    assert policy.required_scope("GET", "/api/v1/threads/audio/capabilities") == "chat"
    assert policy.required_scope("POST", "/api/v1/threads/audio/transcribe") == "chat"
    assert policy.required_scope("POST", "/api/v1/threads/audio/dictate") == "admin"
    assert policy.required_scope("POST", "/api/v1/threads/audio/voice-model") == "admin"


def test_without_consent_nothing_is_transcribed(client, monkeypatch):
    monkeypatch.setattr(audio_ingestion, "validate", lambda *a, **k: pytest.fail("audio was processed"))
    response = post(client)
    assert response.status_code == 422
    assert response.json()["detail"]["error_code"] == "audio_consent_required"


def test_returns_the_words_and_empties_the_no_speech_marker(client, monkeypatch):
    spoken = {"text": " hello "}

    async def transcribe(name, data, provider):
        assert (name, data, provider) == ("dictation.m4a", b"abc", "local")
        return spoken

    monkeypatch.setattr(audio_ingestion, "transcribe", transcribe)
    assert post(client, consent_provider="local").json() == {"text": "hello"}
    spoken["text"] = "[No speech detected]"
    assert post(client, consent_provider="local").json() == {"text": ""}
