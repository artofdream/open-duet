"""Synthetic wire contracts; these fixtures do not claim vendor CLI behavior."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services.acp_adapter import InvalidConfig
from app.services.acp_presets import CopilotAdapter, CursorAdapter, GeminiAdapter, MistralVibeAdapter, OpenCodeAdapter, DevinAdapter, KimiAdapter, cursor_model_id
from app.services.provider_adapter import TurnContext
from tests.services.test_acp_adapter import FakeAcp

FAKE = Path(__file__).with_name("fake_acp_agent.py")


@pytest.fixture
def fake(tmp_path, monkeypatch):
    monkeypatch.setenv("FAKE_ACP_DIR", str(tmp_path))
    monkeypatch.setenv("SUPARAGENT_ENGINE_ENV", "FAKE_*")
    return FakeAcp(tmp_path)


async def run(adapter, fake, **kwargs):
    adapter.config = {"command": f"{sys.executable} {FAKE}", **kwargs.pop("config", {})}
    async def history():
        return []
    ctx = TurnContext(1, 1, "hello", fake.folder, kwargs.pop("model", None), None, None, False, history, engine_config=adapter.config, **kwargs)
    sink = SimpleNamespace(lost=False)
    sink.emit = _emit
    sink.delta = lambda *args: None
    return await adapter.run_turn(ctx, sink, None)


async def _emit(*args):
    pass


async def test_cursor_key_skips_auth_and_confirms_parameterized_model(fake):
    fake.plan(auth_methods=[{"id": "cursor_login"}], session={"models": {"currentModelId": "other[]", "availableModels": [{"modelId": "default[]"}]}})
    result = await run(CursorAdapter(), fake, config={"api_key": "CURSOR_CANARY"}, model="auto")
    assert result.status == "succeeded" and result.model == "default[]"
    assert not fake.received("authenticate")
    assert fake.received("session/set_model")[0]["params"]["modelId"] == "default[]"
    names = next(e["env_names"] for e in fake.log() if e["event"] == "argv")
    assert "CURSOR_API_KEY" in names and "TOKEN_ENCRYPTION_KEYS" not in names


def test_cursor_uses_its_native_reviewer_only_for_approve_for_me():
    adapter = CursorAdapter()
    assert adapter.mode_args(SimpleNamespace(approval_mode="approve_for_me"), {}) == ["--auto-review", "acp"]
    assert adapter.mode_args(SimpleNamespace(approval_mode="ask"), {}) == ["acp"]


async def test_auth_failure_fails_before_prompt_without_ambient_login(fake, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.setenv("HOME", str(fake.folder))
    fake.plan(auth_methods=[{"id": "oauth-personal"}], auth_error="not logged in")
    result = await run(GeminiAdapter(), fake)
    assert result.error_code == "engine_signed_out"
    assert not fake.received("session/prompt")


async def test_auth_failure_can_continue_with_saved_key(fake):
    fake.plan(auth_methods=[{"id": "gemini-api-key"}], auth_error="SAVED_CANARY invalid api key")
    result = await run(GeminiAdapter(), fake, config={"api_key": "SAVED_CANARY"}, model="gemini-test")
    assert result.status == "succeeded" and result.model == "gemini-test"
    assert "SAVED_CANARY" not in str(result)
    argv = next(e["argv"] for e in fake.log() if e["event"] == "argv")
    assert argv == ["--acp", "--approval-mode", "default", "-m", "gemini-test"]


@pytest.mark.parametrize("error", [-32601, -32602])
async def test_pinned_cursor_model_refusal_never_sends_prompt(fake, error):
    fake.plan(model_error=error, session={"models": {"availableModels": [{"modelId": "chosen[]"}]}})
    result = await run(CursorAdapter(), fake, model="chosen")
    assert result.error_code == "engine_model_unavailable" and not fake.received("session/prompt")


async def test_unoffered_opencode_model_fails_before_prompt(fake):
    fake.plan(session={"configOptions": [{"id": "model", "options": [{"value": "provider/good"}]}]})
    result = await run(OpenCodeAdapter(), fake, model="provider/bad")
    assert result.error_code == "engine_model_unavailable" and not fake.received("session/prompt")


async def test_opencode_model_requires_returned_confirmation(fake):
    fake.plan(session={"configOptions": [{"id": "model", "options": [{"value": "provider/good"}]}]})
    result = await run(OpenCodeAdapter(), fake, model="provider/good")
    assert result.status == "succeeded" and result.model == "provider/good"


async def test_gemini_oauth_fixture_expiry_and_refresh(fake, monkeypatch):
    monkeypatch.setenv("HOME", str(fake.folder))
    adapter = GeminiAdapter()
    folder = fake.folder / ".gemini"
    folder.mkdir()
    path = folder / "oauth_creds.json"
    path.write_text(json.dumps({"access_token": "expired", "expiry_date": 1}))
    assert await adapter.signed_in({"HOME": str(fake.folder)}, {}) is False
    path.write_text(json.dumps({"refresh_token": "refresh"}))
    assert await adapter.signed_in({"HOME": str(fake.folder)}, {}) is True


def test_opencode_permission_controls_override_host_and_drop_foreign_keys(monkeypatch):
    monkeypatch.setenv("SUPARAGENT_ENGINE_ENV", "OPENCODE_*")
    monkeypatch.setenv("OPENCODE_PERMISSION", '{"*":"allow"}')
    monkeypatch.setenv("OPENCODE_CONFIG_CONTENT", '{"permission":{"*":"allow"}}')
    monkeypatch.setenv("OPENAI_API_KEY", "foreign")
    adapter = OpenCodeAdapter()
    env = adapter.child_env({}, SimpleNamespace(approval_mode="plan"))
    assert "OPENAI_API_KEY" not in env and "OPENCODE_CONFIG_CONTENT" not in env
    rules = json.loads(env["OPENCODE_PERMISSION"])
    assert "allow" not in rules.values() and rules.get("bash", rules["*"]) == "deny"
    assert env["OPENCODE_DISABLE_PROJECT_CONFIG"] == "1"


def test_config_is_write_only_and_cursor_mapping_is_unambiguous():
    adapter = CursorAdapter()
    saved = adapter.validate_config({"api_key": "CANARY", "command": "cursor-agent"}, None)
    assert "CANARY" not in str(adapter.public_config(saved))
    assert adapter.validate_config({"api_key": "", "command": ""}, saved)["api_key"] == "CANARY"
    assert cursor_model_id("chosen", [{"modelId": "chosen[fast=true]"}, {"modelId": "chosen[]"}]) == "chosen[]"
    with pytest.raises(InvalidConfig):
        adapter.validate_config({"api_key": "bad\nkey"}, None)


async def test_opencode_discovery_never_creates_a_session_and_keeps_last_good(fake):
    fake.plan(cli_models="provider/model-a\nprovider/model-b\ninvalid header\n")
    adapter = OpenCodeAdapter()
    adapter.config = {"command": f"{sys.executable} {Path(__file__).with_name('fake_agent_cli.py')}"}
    probe = await adapter.probe()
    assert probe.ready and probe.signed_in is None and probe.version == "1.2.3"
    assert [m.id for m in probe.models] == ["provider/model-a", "provider/model-b"]
    assert not fake.received("session/new")
    adapter._model_cache = (0, probe.models)
    fake.plan(cli_models="")
    assert [m.id for m in (await adapter.probe()).models] == ["provider/model-a", "provider/model-b"]


async def test_cursor_discovery_parses_synthetic_catalog_markers(fake):
    fake.plan(cli_models="auto - Auto (default)\nchosen - Chosen (current)\n", cli_status="Not logged in")
    adapter = CursorAdapter()
    adapter.config = {"command": f"{sys.executable} {Path(__file__).with_name('fake_agent_cli.py')}"}
    probe = await adapter.probe()
    assert not probe.ready and probe.signed_in is False
    assert [(m.id, m.label, m.default) for m in probe.models] == [("auto", "Auto", True), ("chosen", "Chosen", False)]
    assert not fake.received("session/new")


def test_opencode_default_off_and_explicit_preset_list(monkeypatch):
    from app.services.engine_registry import default_adapters
    monkeypatch.delenv("SUPARAGENT_PRESET_ENGINES", raising=False)
    assert {"gemini", "cursor", "openrouter"} <= default_adapters().keys()
    assert "opencode" not in default_adapters()
    monkeypatch.setenv("SUPARAGENT_PRESET_ENGINES", "opencode")
    assert "opencode" in default_adapters() and "gemini" not in default_adapters()
    monkeypatch.setenv("SUPARAGENT_PRESET_ENGINES", "")
    assert not ({"gemini", "cursor", "opencode", "openrouter"} & default_adapters().keys())


async def test_prompt_errors_redact_saved_keys_before_output_clipping(fake):
    key = "LONG_CANARY_" + "a" * 2500
    fake.plan({"type": "error", "message": f"Upstream error {key}"})
    result = await run(CursorAdapter(), fake, config={"api_key": key})
    assert result.error_code == "acp_error"
    assert "[redacted]" in result.error and "LONG_CANARY" not in result.error


def test_saved_api_key_can_be_explicitly_cleared():
    adapter = CursorAdapter()
    result = adapter.validate_config({"clear_api_key": True}, {"api_key": "OLD_CANARY"})
    assert result["api_key"] is None and adapter.public_config(result)["has_api_key"] is False


COPILOT_MODELS = {"configOptions": [{"id": "model", "currentValue": "auto", "options": [{"value": "auto"}, {"value": "gpt-test"}]}]}


async def test_copilot_launches_over_stdio_and_leaves_auto_alone(fake):
    fake.plan(session=COPILOT_MODELS)
    result = await run(CopilotAdapter(), fake, config={"api_key": "COPILOT_CANARY"})
    assert result.status == "succeeded" and result.model == "auto"
    argv = next(e for e in fake.log() if e["event"] == "argv")
    assert argv["argv"] == ["--acp", "--stdio"]
    assert "COPILOT_GITHUB_TOKEN" in argv["env_names"] and "TOKEN_ENCRYPTION_KEYS" not in argv["env_names"]
    assert not fake.received("session/set_config_option")


async def test_copilot_model_is_set_over_acp_and_confirmed(fake):
    fake.plan(session=COPILOT_MODELS)
    result = await run(CopilotAdapter(), fake, model="gpt-test")
    assert result.status == "succeeded" and result.model == "gpt-test"
    assert fake.received("session/set_config_option")[0]["params"]["value"] == "gpt-test"


async def test_copilot_unoffered_model_fails_before_prompt(fake):
    fake.plan(session=COPILOT_MODELS)
    result = await run(CopilotAdapter(), fake, model="not-offered")
    assert result.error_code == "engine_model_unavailable" and not fake.received("session/prompt")


def test_copilot_only_an_error_naming_the_login_is_a_sign_in_problem():
    adapter = CopilotAdapter()
    assert adapter.is_auth_error(RuntimeError("Not signed in. Run copilot login first."))
    assert not adapter.is_auth_error(RuntimeError("max tokens reached"))
    assert not adapter.is_auth_error(RuntimeError("the MCP server refused the credential"))


async def test_copilot_token_in_the_environment_counts_as_signed_in():
    adapter = CopilotAdapter()
    assert await adapter.signed_in({"GH_TOKEN": "x"}, {}) is True
    assert await adapter.signed_in({}, {}) is None


def test_copilot_is_off_by_default_and_on_when_listed(monkeypatch):
    from app.services.engine_registry import default_adapters
    monkeypatch.delenv("SUPARAGENT_PRESET_ENGINES", raising=False)
    assert "copilot" not in default_adapters()
    monkeypatch.setenv("SUPARAGENT_PRESET_ENGINES", "copilot")
    assert "copilot" in default_adapters()


VIBE_SESSION = {"configOptions": [
    {"id": "mode", "currentValue": "auto-approve", "options": [{"value": "default"}, {"value": "plan"}, {"value": "auto-approve"}]},
    {"id": "model", "currentValue": "mistral-medium-3.5", "options": [{"value": "mistral-medium-3.5"}, {"value": "codestral"}]},
    {"id": "thinking", "type": "select", "currentValue": "off", "options": [{"value": "off"}, {"value": "high"}]},
]}


async def test_vibe_sets_the_ask_mode_even_when_the_session_opens_permissive(fake):
    fake.plan(session=VIBE_SESSION)
    result = await run(MistralVibeAdapter(), fake, config={"api_key": "MISTRAL_CANARY"})
    assert result.status == "succeeded"
    argv = next(e for e in fake.log() if e["event"] == "argv")
    assert argv["argv"] == [] and "MISTRAL_API_KEY" in argv["env_names"]
    modes = [c["params"]["value"] for c in fake.received("session/set_config_option") if c["params"]["configId"] == "mode"]
    assert modes == ["default"]


async def test_vibe_plan_level_uses_the_plan_mode(fake):
    fake.plan(session=VIBE_SESSION)
    result = await run(MistralVibeAdapter(), fake, approval_mode="plan")
    assert result.status == "succeeded"
    assert fake.received("session/set_config_option")[0]["params"]["value"] == "plan"


async def test_vibe_unconfirmed_or_missing_mode_fails_before_prompt(fake):
    fake.plan(session=VIBE_SESSION, mode_result="auto-approve")
    result = await run(MistralVibeAdapter(), fake)
    assert result.error_code == "engine_permission_mode_unavailable" and not fake.received("session/prompt")


async def test_vibe_without_a_mode_option_fails_before_prompt(fake):
    fake.plan(session={"configOptions": [VIBE_SESSION["configOptions"][1]]})
    result = await run(MistralVibeAdapter(), fake)
    assert result.error_code == "engine_permission_mode_unavailable" and not fake.received("session/prompt")


async def test_vibe_model_and_thinking_level_ride_the_session(fake):
    fake.plan(session=VIBE_SESSION)
    result = await run(MistralVibeAdapter(), fake, model="codestral", effort="high")
    assert result.status == "succeeded" and result.model == "codestral"
    sent = {(c["params"]["configId"], c["params"]["value"]) for c in fake.received("session/set_config_option")}
    assert ("model", "codestral") in sent and ("mode", "default") in sent


def test_mode_choice_never_invents_an_unoffered_mode():
    from app.services.acp_presets import pick_mode
    assert pick_mode(["default", "plan"], "ask") == "default"
    assert pick_mode(["default", "plan"], "full_access") == "default"
    assert pick_mode(["default", "Accept-Edits"], "accept_edits") == "Accept-Edits"
    assert pick_mode(["auto-approve"], "ask") is None
    assert pick_mode(["default"], "plan") is None


async def test_vibe_sign_in_markers_and_missing_key_error(tmp_path):
    adapter = MistralVibeAdapter()
    env = {"HOME": str(tmp_path)}
    assert await adapter.signed_in(env, {}) is None
    assert await adapter.signed_in({"MISTRAL_API_KEY": "k"}, {}) is True
    (tmp_path / ".vibe").mkdir()
    (tmp_path / ".vibe" / "whoami_cache.json").write_text('{"customer_id": "c"}')
    assert await adapter.signed_in(env, {}) is True
    assert adapter.is_auth_error(RuntimeError("Missing API key for mistral provider."))
    assert not adapter.is_auth_error(RuntimeError("rate limited"))


def test_vibe_is_off_by_default_and_on_when_listed(monkeypatch):
    from app.services.engine_registry import default_adapters
    monkeypatch.delenv("SUPARAGENT_PRESET_ENGINES", raising=False)
    assert "vibe" not in default_adapters()
    monkeypatch.setenv("SUPARAGENT_PRESET_ENGINES", "vibe")
    assert "vibe" in default_adapters()


DEVIN_SESSION = {"configOptions": [
    {"id": "mode", "currentValue": "bypass", "options": [{"value": "accept-edits"}, {"value": "smart"}, {"value": "ask"}, {"value": "plan"}, {"value": "bypass"}]},
    {"id": "model", "currentValue": "swe-test", "options": [{"value": "swe-test"}, {"value": "other-test"}]},
]}


async def test_devin_runs_acp_in_accept_edits_even_when_it_opens_in_bypass(fake):
    fake.plan(session=DEVIN_SESSION)
    result = await run(DevinAdapter(), fake)
    assert result.status == "succeeded" and result.model == "swe-test"
    argv = next(e["argv"] for e in fake.log() if e["event"] == "argv")
    assert argv == ["acp"]
    sent = [(c["params"]["configId"], c["params"]["value"]) for c in fake.received("session/set_config_option")]
    assert sent == [("mode", "accept-edits")]


async def test_devin_plan_level_uses_plan(fake):
    fake.plan(session=DEVIN_SESSION)
    assert (await run(DevinAdapter(), fake, approval_mode="plan")).status == "succeeded"
    assert fake.received("session/set_config_option")[0]["params"]["value"] == "plan"


async def test_devin_unoffered_mode_fails_closed(fake):
    fake.plan(session={"configOptions": [{"id": "mode", "options": [{"value": "bypass"}]}]})
    result = await run(DevinAdapter(), fake)
    assert result.error_code == "engine_permission_mode_unavailable" and not fake.received("session/prompt")


async def test_devin_key_goes_to_authenticate_meta_never_argv(fake):
    fake.plan(session=DEVIN_SESSION, auth_methods=[{"id": "devin-browser"}])
    result = await run(DevinAdapter(), fake, config={"api_key": "DEVIN_CANARY"})
    assert result.status == "succeeded"
    auth = fake.received("authenticate")[0]["params"]
    assert auth == {"methodId": "devin-browser", "_meta": {"api_key": "DEVIN_CANARY"}}
    argv = next(e for e in fake.log() if e["event"] == "argv")
    assert "DEVIN_CANARY" not in str(argv["argv"]) and "WINDSURF_API_KEY" in argv["env_names"]


async def test_devin_without_a_key_does_not_authenticate_and_signed_out_error_is_clean(fake, monkeypatch):
    monkeypatch.delenv("WINDSURF_API_KEY", raising=False)
    fake.plan(session=DEVIN_SESSION, auth_methods=[{"id": "devin-browser"}])
    assert (await run(DevinAdapter(), fake)).status == "succeeded"
    assert not fake.received("authenticate")
    assert DevinAdapter().is_auth_error(RuntimeError("Not signed in. Run devin auth login."))


async def test_devin_agent_default_model_sends_nothing_and_other_model_is_confirmed(fake):
    fake.plan(session=DEVIN_SESSION)
    await run(DevinAdapter(), fake, model="agent-default")
    assert [c["params"]["configId"] for c in fake.received("session/set_config_option")] == ["mode"]
    result = await run(DevinAdapter(), fake, model="other-test")
    assert result.status == "succeeded" and result.model == "other-test"


async def test_devin_credentials_file_counts_as_signed_in(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    adapter = DevinAdapter()
    env = {"HOME": str(tmp_path)}
    assert await adapter.signed_in(env, {}) is None
    (tmp_path / ".config" / "devin").mkdir(parents=True)
    (tmp_path / ".config" / "devin" / "credentials.toml").write_text("x")
    assert await adapter.signed_in(env, {}) is True
    assert await adapter.signed_in({"WINDSURF_API_KEY": "k"}, {}) is True


def test_devin_is_off_by_default_and_on_when_listed(monkeypatch):
    from app.services.engine_registry import default_adapters
    monkeypatch.delenv("SUPARAGENT_PRESET_ENGINES", raising=False)
    assert "devin" not in default_adapters()
    monkeypatch.setenv("SUPARAGENT_PRESET_ENGINES", "devin")
    assert "devin" in default_adapters()


KIMI_SESSION = {
    "modes": {"currentModeId": "default", "availableModes": [{"id": "default"}, {"id": "plan"}, {"id": "auto"}, {"id": "yolo"}]},
    "configOptions": [{"id": "model", "currentValue": "k-one", "options": [{"value": "k-one"}, {"value": "k-two"}]}],
}


async def test_kimi_runs_acp_and_always_sets_the_default_mode(fake):
    fake.plan(session=KIMI_SESSION)
    result = await run(KimiAdapter(), fake, approval_mode="approve_for_me")
    assert result.status == "succeeded" and result.model == "k-one"
    assert next(e["argv"] for e in fake.log() if e["event"] == "argv") == ["acp"]
    assert [c["params"]["modeId"] for c in fake.received("session/set_mode")] == ["default"]


async def test_kimi_plan_level_uses_plan_and_never_picks_yolo_or_auto(fake):
    fake.plan(session=KIMI_SESSION)
    assert (await run(KimiAdapter(), fake, approval_mode="plan")).status == "succeeded"
    assert fake.received("session/set_mode")[0]["params"]["modeId"] == "plan"
    from app.services.acp_presets import KIMI_MODES, pick_mode
    assert pick_mode(["auto", "yolo"], "ask", KIMI_MODES) is None
    assert pick_mode(["auto", "yolo"], "full_access", KIMI_MODES) is None


async def test_kimi_without_an_offered_mode_fails_before_prompt(fake):
    fake.plan(session={"configOptions": KIMI_SESSION["configOptions"]})
    result = await run(KimiAdapter(), fake)
    assert result.error_code == "engine_permission_mode_unavailable" and not fake.received("session/prompt")


async def test_kimi_model_is_set_through_the_session_option_not_argv(fake):
    fake.plan(session=KIMI_SESSION)
    result = await run(KimiAdapter(), fake, model="k-two")
    assert result.status == "succeeded" and result.model == "k-two"
    sent = fake.received("session/set_config_option")[0]["params"]
    assert sent["configId"] == "model" and sent["value"] == "k-two"
    assert "-m" not in next(e["argv"] for e in fake.log() if e["event"] == "argv")


def test_kimi_accepts_no_key_and_keeps_only_program_and_model():
    adapter = KimiAdapter()
    saved = adapter.validate_config({"api_key": "KIMI_CANARY", "command": "kimi", "model": "k-one"}, {"api_key": "OLD"})
    assert saved == {"command": "kimi", "model": "k-one", "api_key": None}
    assert "KIMI_CANARY" not in str(adapter.public_config(saved)) and adapter.public_config(saved)["has_api_key"] is False
    assert "api_key" not in [f["name"] for f in adapter.config_fields]


async def test_kimi_sign_in_reads_only_live_credential_files(tmp_path):
    adapter = KimiAdapter()
    env = {"KIMI_CODE_HOME": str(tmp_path / "home")}
    assert await adapter.signed_in(env, {}) is False
    credentials = tmp_path / "home" / "credentials"
    credentials.mkdir(parents=True)
    (credentials / "kimi-code.json").write_text(json.dumps({"access_token": "", "refresh_token": ""}))
    assert await adapter.signed_in(env, {}) is False  # a revoked sign-in is kept as an empty token file
    (credentials / "kimi-code-env-0a1b.json").write_text("not json")
    assert await adapter.signed_in(env, {}) is False
    (credentials / "kimi-code-env-0a1b.json").write_text(json.dumps({"access_token": "t", "refresh_token": "r"}))
    assert await adapter.signed_in(env, {}) is True
    (credentials / "kimi-code-env-0a1b.json").unlink()
    (credentials / "other.json").write_text(json.dumps({"access_token": "t"}))
    assert await adapter.signed_in(env, {}) is False
    assert KimiAdapter().is_auth_error(RuntimeError("Not signed in. Run kimi login."))


def test_kimi_is_off_by_default_and_on_when_listed(monkeypatch):
    from app.services.engine_registry import default_adapters
    monkeypatch.delenv("SUPARAGENT_PRESET_ENGINES", raising=False)
    assert "kimi" not in default_adapters()
    monkeypatch.setenv("SUPARAGENT_PRESET_ENGINES", "kimi")
    assert "kimi" in default_adapters()
