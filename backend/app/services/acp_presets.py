"""Vendor presets sharing the generic ACP transport and approval gate.

CLI contracts are covered with synthetic agents; see docs/ENGINES.md for the
separate record of real CLI verification.
"""
import json
import re
import sys
import time
from pathlib import Path

from app.core import app_settings
from app.services import cli_probe, local_claude_runner
from app.services.acp_adapter import AcpAdapter, InvalidConfig, normalize_effort, resolve_command, split_command
from app.services.engine_registry import check_model_id
from app.services.provider_adapter import EngineProbe, ModelOption

FIELDS = [
    {"name": "api_key", "label": "API key", "kind": "secret"},
    {"name": "model", "label": "Default model", "advanced": True},
    {"name": "command", "label": "Program path", "advanced": True, "help": "Program only; the ACP arguments are added automatically."},
]


class PresetAdapter(AcpAdapter):
    preset = True
    custom_models = True
    config_fields = FIELDS
    credential_names = ()
    default_program = ""
    state_dirs = ()

    def __init__(self):
        super().__init__()
        self._model_cache = (0.0, [])

    async def refresh_models(self):
        self._model_cache = (0.0, [])

    def program(self, config):
        return resolve_command(config.get("command") or self.default_program)

    def validate_config(self, payload, current):
        current = current or {}
        command = payload.get("command") or ""
        if not isinstance(command, str) or len(command) > 1000 or any(ord(c) < 32 for c in command):
            raise InvalidConfig("The program must be one line of at most 1000 characters.")
        if command.strip():
            split_command(command)
        model = payload.get("model") or None
        if model is not None:
            check_model_id(model)
        key = payload.get("api_key")
        if key is not None and (not isinstance(key, str) or any(ord(c) < 32 for c in key) or len(key) > 16_000):
            raise InvalidConfig("The API key must be one line of text.")
        return {"command": command.strip() or None, "model": model, "api_key": None if payload.get("clear_api_key") else (key.strip() if key else current.get("api_key"))}

    def public_config(self, config):
        config = config or {}
        return {"command": config.get("command"), "model": config.get("model"), "has_api_key": bool(config.get("api_key"))}

    def child_env(self, config, ctx=None):
        extra = {self.credential_names[0]: config["api_key"]} if config.get("api_key") else {}
        return local_claude_runner.child_env(extra_names=self.credential_names, extra_env=extra)

    async def signed_in(self, env, config):
        return True if any(env.get(name) for name in self.credential_names) else None

    async def auth_failure_allowed(self, env, config):
        return await self.signed_in(env, config) is True

    async def live_models(self, program, env):
        return self.models

    async def probe(self, *, handshake=True):
        if sys.platform == "win32":
            return EngineProbe(installed=False, ready=False, reason="Preset CLIs are not supported on Windows yet. Use a custom ACP command or an API endpoint.")
        config = self.config or {}
        try:
            program = self.program(config)
        except InvalidConfig:
            return EngineProbe(installed=False, ready=False, reason="The saved program could not be read.")
        if not program:
            return EngineProbe(installed=False, ready=False, reason=f"Install {self.label}, or set its program path in Settings → Engines.")
        env = self.child_env(config)
        signed = await self.signed_in(env, config)
        version = await cli_probe.run([*program, "--version"], timeout=2, env=env)
        # Version output is untrusted and may contain account details. Keep only
        # a conventional numeric version token, never the command's raw output.
        number = re.search(r"\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b", version.stdout) if version.ok else None
        models = await self.live_models(program, env)
        ready = signed is not False
        if self.key == "opencode":
            ready = bool(models)
        reason = None if ready else ("OpenCode lists no models; run `opencode auth login` or save a key." if self.key == "opencode" else self.signed_out_message())
        return EngineProbe(installed=True, ready=ready, signed_in=signed, version=number.group() if number else None, reason=reason, models=models)


class GeminiAdapter(PresetAdapter):
    key = "gemini"
    label = "Gemini CLI"
    default_program = "gemini"
    credential_names = ("GEMINI_API_KEY", "GOOGLE_API_KEY")
    state_dirs = ("~/.gemini",)
    models = [ModelOption("gemini-2.5-pro", "Gemini 2.5 Pro"), ModelOption("gemini-2.5-flash", "Gemini 2.5 Flash")]
    setup = {"install": "npm install -g @google/gemini-cli", "sign_in": "gemini", "docs_url": "https://geminicli.com/docs/", "credential": "either", "notes": ["Use an API key, opt-in Vertex configuration, or an existing CLI login. Consumer login availability depends on Google's current policy.", "Windows presets are not supported yet."]}

    def mode_args(self, ctx, config):
        model = (ctx.model if ctx else None) or config.get("model")
        return ["--acp", "--approval-mode", "default", *(["-m", model] if model else [])]

    async def signed_in(self, env, config):
        if await super().signed_in(env, config):
            return True
        if env.get("GOOGLE_GENAI_USE_VERTEXAI", "").lower() in ("true", "1") and env.get("GOOGLE_CLOUD_PROJECT"):
            return True
        try:
            data = json.loads((Path(env.get("HOME", str(Path.home()))) / ".gemini/oauth_creds.json").read_text())
            return bool(data.get("refresh_token") or (data.get("access_token") and isinstance(data.get("expiry_date"), (int, float)) and data["expiry_date"] > time.time() * 1000))
        except (OSError, ValueError, TypeError):
            return False

    def authenticate(self, methods, env):
        ids = {m.get("id") for m in methods if isinstance(m, dict)}
        preferred = ["gemini-api-key"] if any(env.get(n) for n in self.credential_names) else (["vertex-ai"] if env.get("GOOGLE_GENAI_USE_VERTEXAI", "").lower() in ("true", "1") else ["oauth-personal"])
        return next((m for m in preferred if m in ids), None)

    async def select_model(self, call, session_id, session, model, effort=None):
        # Gemini selects via argv. An explicit contradictory session report is
        # a refusal; old CLIs omit model metadata, so argv is the only contract.
        reported = session.get("models", {}).get("currentModelId") if isinstance(session.get("models"), dict) else None
        if model and reported and model != reported:
            raise InvalidConfig("The CLI selected a different model.")
        if effort:
            effort_opt = next((o for o in session.get("configOptions", []) if isinstance(o, dict) and o.get("id") in ("thought_level", "effort")), None)
            if effort_opt and effort_opt.get("type") == "select":
                current_effort = effort_opt.get("currentValue")
                options = effort_opt.get("options", [])
                wire_map = {normalize_effort(o.get("value", "")): o.get("value") for o in options if isinstance(o, dict)}
                target_wire = wire_map.get(effort)
                if target_wire and target_wire != current_effort:
                    await call("session/set_config_option", {"sessionId": session_id, "configId": effort_opt.get("id"), "value": target_wire}, handle_incoming=True)
        return model or reported


def session_models(session):
    data = session.get("models")
    return data if isinstance(data, dict) else {}


def cursor_model_id(model, available):
    ids = [m["modelId"] for m in available if isinstance(m, dict) and isinstance(m.get("modelId"), str)]
    if model in ids:
        return model
    base = "default" if model in ("auto", "default") else model
    matches = [m for m in ids if m.split("[", 1)[0] == base and "fast=true" not in m and "fast=1" not in m]
    if len(matches) == 1:
        return matches[0]
    return None


class CursorAdapter(PresetAdapter):
    key = "cursor"
    label = "Cursor"
    default_program = "cursor-agent"
    credential_names = ("CURSOR_API_KEY", "CURSOR_AUTH_TOKEN")
    state_dirs = ("~/.cursor", "~/.config/cursor")
    models = [ModelOption("auto", "Auto")]
    setup = {"install": "curl https://cursor.com/install -fsS | bash", "sign_in": "cursor-agent login", "docs_url": "https://cursor.com/docs/cli", "credential": "either", "notes": ["Cursor's own allow rules can skip approval requests. Review its CLI configuration.", "Interactive Cursor question cards and Windows presets are not supported yet."]}

    def mode_args(self, ctx, config):
        # Cursor's native reviewer is narrower than --force: it reviews
        # eligible requests and leaves the rest on the ACP approval path.
        review_args = ["--auto-review"] if ctx and ctx.approval_mode == "approve_for_me" else []
        return [*review_args, "acp"]

    async def signed_in(self, env, config):
        if await super().signed_in(env, config):
            return True
        program = self.program(config)
        result = await cli_probe.run([*program, "status"], timeout=3, env=env) if program else None
        if result and not result.timed_out:
            text = (result.stdout + result.stderr).lower()
            if "not logged in" in text or "not authenticated" in text:
                return False
            if "logged in" in text or "authenticated as" in text:
                return True
        return None

    def authenticate(self, methods, env):
        if any(env.get(n) for n in self.credential_names):
            return None
        return "cursor_login" if any(isinstance(m, dict) and m.get("id") == "cursor_login" for m in methods) else None

    async def live_models(self, program, env):
        now, cached = self._model_cache
        if cached and time.monotonic() - now < 600:
            return cached
        result = await cli_probe.run([*program, "models"], timeout=3, env=env)
        models = []
        if result.ok:
            for line in result.stdout.splitlines():
                match = re.match(r"^\s*([A-Za-z0-9][A-Za-z0-9._:/@+\-\[\]]*)\s+-\s+(.+)$", line)
                if match:
                    slug, label = match.groups()
                    models.append(ModelOption(slug, re.sub(r"\s*\((?:default|current)\)", "", label), "(default)" in label))
        if models:
            self._model_cache = (time.monotonic(), models[:600])
        return models[:600] or cached or self.models

    async def select_model(self, call, session_id, session, model, effort=None):
        data = session_models(session)
        current = data.get("currentModelId")
        if not model:
            return current
        mapped = cursor_model_id(model, data.get("availableModels") or [])
        if not mapped:
            raise InvalidConfig("The session did not offer this model.")
        if mapped != current:
            await call("session/set_model", {"sessionId": session_id, "modelId": mapped}, handle_incoming=True)
        return mapped


EFFORT_OPTION_IDS = ("thought_level", "effort")


def config_option(session, *ids):
    """The session's select-style config option with one of these ids, or None."""
    return next((o for o in (session.get("configOptions") or []) if isinstance(o, dict) and o.get("id") in ids), None)


def option_values(option):
    """Every value an option offers, flattening grouped options."""
    values = []
    for item in option.get("options", []):
        values.extend(item.get("options", []) if isinstance(item, dict) and "options" in item else [item])
    return {v.get("value") for v in values if isinstance(v, dict)}


async def set_effort_option(call, session_id, session, effort, ids=EFFORT_OPTION_IDS):
    """Move the session's effort-style option to the wire value that matches `effort`, when it offers one."""
    option = config_option(session, *ids)
    if not effort or not option or option.get("type") != "select":
        return
    wire_map = {normalize_effort(o.get("value", "")): o.get("value") for o in option.get("options", []) if isinstance(o, dict)}
    target = wire_map.get(effort)
    if target and target != option.get("currentValue"):
        await call("session/set_config_option", {"sessionId": session_id, "configId": option.get("id"), "value": target}, handle_incoming=True)


async def select_model_option(call, session_id, session, model, effort=None, *, keep=(), effort_ids=EFFORT_OPTION_IDS):
    """Select a model through the session's `model` config option and require the agent to confirm it.

    A model in `keep` means "leave the session as the agent opened it" and sends nothing.
    """
    option = config_option(session, "model")
    if not option:
        if model and model not in keep:
            raise InvalidConfig("The CLI did not offer model configuration.")
        return session_models(session).get("currentModelId")
    if not model or model in keep:
        return option.get("currentValue") or model
    if model not in option_values(option):
        raise InvalidConfig("The session did not offer this model.")
    result = await call("session/set_config_option", {"sessionId": session_id, "configId": "model", "value": model}, handle_incoming=True)
    confirmed = next((o.get("currentValue") for o in (result or {}).get("configOptions", []) if isinstance(o, dict) and o.get("id") == "model"), None)
    if confirmed != model:
        raise InvalidConfig("The engine did not confirm this model.")
    await set_effort_option(call, session_id, result or session, effort, effort_ids)
    return confirmed


# Names an agent may give each approval level. A level whose names the session does not offer is refused, never
# guessed: an unoffered or unconfirmed mode must not leave the agent on a more permissive native default.
MODE_CANDIDATES = {
    "ask": ("default", "ask", "normal"),
    "accept_edits": ("accept_edits", "acceptedits", "accept-edits", "auto_edit", "auto-edit", "auto-accept"),
    "plan": ("plan",),
}


def pick_mode(offered, approval_mode, table=MODE_CANDIDATES):
    """The offered mode id for this approval level, or None. approve_for_me and full_access run as ask."""
    level = approval_mode if approval_mode in table else "ask"
    by_name = {str(m).lower(): m for m in offered}
    return next((by_name[c] for c in table[level] if c in by_name), None)


async def set_mode_option(call, session_id, session, approval_mode, table=MODE_CANDIDATES):
    """Set the session's `mode` config option for this approval level and require the agent to confirm it."""
    option = config_option(session, "mode")
    target = pick_mode(option_values(option), approval_mode, table) if option else None
    if not target:
        raise InvalidConfig("The CLI did not offer a mode for this approval level.")
    result = await call("session/set_config_option", {"sessionId": session_id, "configId": "mode", "value": target}, handle_incoming=True)
    confirmed = next((o.get("currentValue") for o in (result or {}).get("configOptions", []) if isinstance(o, dict) and o.get("id") == "mode"), None)
    if confirmed != target:
        raise InvalidConfig("The CLI did not confirm the approval mode.")


class OpenCodeAdapter(PresetAdapter):
    key = "opencode"
    label = "OpenCode (experimental)"
    default_program = "opencode"
    credential_names = ("OPENCODE_API_KEY",)
    state_dirs = ("~/.local/share/opencode", "~/.config/opencode", "~/.cache/opencode")
    setup = {"install": "npm install -g opencode-ai", "sign_in": "opencode auth login", "docs_url": "https://opencode.ai/docs/", "credential": "either", "notes": ["Experimental: enable with SUPARAGENT_PRESET_ENGINES=opencode. Permission overrides require a real CLI adversarial configuration check before default enablement.", "Windows presets are not supported yet."]}

    def mode_args(self, ctx, config):
        return ["acp"]

    def child_env(self, config, ctx=None):
        env = super().child_env(config, ctx)
        # Ambient provider keys must not silently select a billed provider.
        for name in list(env):
            if name.endswith(("_API_KEY", "_AUTH_TOKEN")) and name not in self.credential_names:
                env.pop(name)
        for name in ("OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"):
            env.pop(name, None)
        deny = ctx is not None and (ctx.approval_mode == "plan" or not app_settings.get("LOCAL_TOOLS_ENABLED"))
        rules = {"*": "ask", "edit": "deny" if deny else "ask", "bash": "deny" if deny else "ask", "webfetch": "ask", "external_directory": "ask"}
        if ctx is not None and not app_settings.get("LOCAL_TOOLS_ENABLED"):
            rules = {"*": "deny"}
        env.update(OPENCODE_PERMISSION=json.dumps(rules), OPENCODE_DISABLE_PROJECT_CONFIG="1")
        return env

    async def signed_in(self, env, config):
        return None

    async def live_models(self, program, env):
        now, cached = self._model_cache
        if cached and time.monotonic() - now < 600:
            return cached
        result = await cli_probe.run([*program, "models"], timeout=3, env=env)
        models = []
        if result.ok:
            for line in result.stdout.splitlines():
                slug = line.strip()
                if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,199}", slug) and "/" in slug:
                    models.append(ModelOption(slug, slug))
        if models:
            self._model_cache = (time.monotonic(), models[:600])
        return models[:600] or cached

    async def select_model(self, call, session_id, session, model, effort=None):
        return await select_model_option(call, session_id, session, model, effort)


class CopilotAdapter(PresetAdapter):
    """GitHub Copilot CLI over ACP (`copilot --acp --stdio`), billed to the signed-in Copilot plan."""

    key = "copilot"
    label = "GitHub Copilot (experimental)"
    default_program = "copilot"
    # The CLI reads these in this order; each beats its stored login.
    credential_names = ("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")
    state_dirs = ("~/.copilot",)
    # Auto lets Copilot choose; any other model id is checked against what the session offers.
    models = [ModelOption("auto", "Auto", True)]
    setup = {
        "install": "npm install -g @github/copilot",
        "sign_in": "copilot login",
        "docs_url": "https://github.com/github/copilot-cli",
        "credential": "either",
        "notes": [
            "Experimental. Servers enable it with SUPARAGENT_PRESET_ENGINES=copilot; the desktop app uses Settings → Engines. Usage is billed to your Copilot plan; premium models count more than one request.",
            "Copilot's own allow-all option stays off, so every tool request reaches the approval card.",
        ],
    }

    def mode_args(self, ctx, config):
        return ["--acp", "--stdio"]

    def is_auth_error(self, exc):
        # Only an error that names the login counts; a "max tokens" or an MCP server's refusal does not.
        return super().is_auth_error(exc) or "copilot login" in str(exc).lower()

    async def select_model(self, call, session_id, session, model, effort=None):
        return await select_model_option(
            call, session_id, session, model, effort, keep=("auto",), effort_ids=(*EFFORT_OPTION_IDS, "reasoning_effort"),
        )


class MistralVibeAdapter(PresetAdapter):
    """Mistral Vibe over ACP (`vibe-acp`), billed to the Mistral account or key it uses."""

    key = "vibe"
    label = "Mistral Vibe (experimental)"
    default_program = "vibe-acp"
    credential_names = ("MISTRAL_API_KEY",)
    state_dirs = ("~/.vibe",)
    models = [
        ModelOption("mistral-medium-3.5", "Mistral Medium 3.5", True),
        ModelOption("mistral-medium", "Mistral Medium"),
        ModelOption("mistral-large", "Mistral Large"),
        ModelOption("codestral", "Codestral"),
    ]
    setup = {
        "install": "curl -LsSf https://mistral.ai/vibe/install.sh | bash",
        "sign_in": "vibe",
        "docs_url": "https://github.com/mistralai/mistral-vibe",
        "credential": "either",
        "notes": [
            "Experimental. Servers enable it with SUPARAGENT_PRESET_ENGINES=vibe; the desktop app uses Settings → Engines. Sign in once in a terminal with `vibe`, or save a Mistral API key here.",
            "This app never opens Vibe's browser sign-in from the server; a missing key or login ends the turn as signed out.",
        ],
    }

    def mode_args(self, ctx, config):
        return []

    def vibe_home(self, env):
        return Path(env.get("VIBE_HOME") or Path(env.get("HOME") or Path.home()) / ".vibe")

    async def signed_in(self, env, config):
        if await super().signed_in(env, config):
            return True
        try:
            text = (self.vibe_home(env) / "whoami_cache.json").read_text(encoding="utf-8")
        except OSError:
            return None  # a macOS keychain sign-in leaves no file this app can read
        return True if ("customer_id" in text or "api_base" in text) else None

    def is_auth_error(self, exc):
        return super().is_auth_error(exc) or "missing api key" in str(exc).lower()

    async def configure_session(self, call, session_id, session, ctx):
        await set_mode_option(call, session_id, session, getattr(ctx, "approval_mode", None))

    async def select_model(self, call, session_id, session, model, effort=None):
        return await select_model_option(call, session_id, session, model, effort, effort_ids=(*EFFORT_OPTION_IDS, "thinking"))


DEVIN_MODES = {
    # Devin's own `ask` mode is not an edit mode; accept-edits is the strictest one that can still edit.
    "ask": ("accept-edits",),
    "accept_edits": ("accept-edits",),
    "plan": ("plan",),
}


class DevinAdapter(PresetAdapter):
    """Devin CLI over ACP (`devin acp`), billed to the Devin account it is signed in to, or to WINDSURF_API_KEY."""

    key = "devin"
    label = "Devin (experimental)"
    default_program = "devin"
    credential_names = ("WINDSURF_API_KEY",)
    state_dirs = ("~/.local/share/devin", "~/.config/devin")
    # Leaves the session on the model the person set in Devin itself; any other id must be offered by the session.
    models = [ModelOption("agent-default", "Devin default", True)]
    setup = {
        "sign_in": "devin auth login",
        "docs_url": "https://docs.devin.ai/cli/enterprise/devin-auth",
        "credential": "either",
        "notes": [
            "Experimental. Servers enable it with SUPARAGENT_PRESET_ENGINES=devin; the desktop app uses Settings → Engines. Sign in once with `devin auth login`, or save a key here.",
            "Devin's accept-edits mode lets it change files without asking first; shell commands still reach the approval card. Plan mode edits nothing.",
        ],
    }

    def mode_args(self, ctx, config):
        return ["acp"]

    def credential_files(self, env):
        home = Path(env.get("HOME") or env.get("USERPROFILE") or Path.home())
        if sys.platform == "win32":
            dirs = [Path(env.get("APPDATA") or home / "AppData" / "Roaming")]
        else:
            dirs = [Path(env.get("XDG_DATA_HOME") or home / ".local" / "share"), Path(env.get("XDG_CONFIG_HOME") or home / ".config")]
        return [d / "devin" / "credentials.toml" for d in dirs]

    async def signed_in(self, env, config):
        if await super().signed_in(env, config):
            return True
        return True if any(f.is_file() for f in self.credential_files(env)) else None

    def authenticate(self, methods, env):
        if not env.get("WINDSURF_API_KEY"):
            return None
        ids = [m.get("id") for m in methods if isinstance(m, dict) and isinstance(m.get("id"), str)]
        return "devin-browser" if "devin-browser" in ids else next((i for i in ids if i.startswith("devin-")), None)

    def auth_meta(self, env):
        key = (env.get("WINDSURF_API_KEY") or "").strip()
        return {"api_key": key} if key else None

    def is_auth_error(self, exc):
        return super().is_auth_error(exc) or "devin auth login" in str(exc).lower()

    async def configure_session(self, call, session_id, session, ctx):
        await set_mode_option(call, session_id, session, getattr(ctx, "approval_mode", None), DEVIN_MODES)

    async def select_model(self, call, session_id, session, model, effort=None):
        return await select_model_option(call, session_id, session, model, effort, keep=("agent-default",))


KIMI_MODES = {
    # Kimi offers default, plan, auto and yolo. Auto and yolo run commands without asking, so accept-edits has no
    # matching mode and runs as ask.
    "ask": ("default",),
    "accept_edits": ("default",),
    "plan": ("plan",),
}
# A kimi.com login lives in credentials/kimi-code.json, a kimi.ai one in credentials/kimi-code-env-<hash>.json.
KIMI_TOKEN_FILE = re.compile(r"^kimi-code(?:-env-[0-9a-f]+)?\.json$")


def kimi_token_held(path):
    """A credential file with a token in it; a sign-in the provider revoked is kept as both tokens empty."""
    try:
        token = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(token, dict):
        return False
    return not (token.get("access_token") == "" and token.get("refresh_token") == "")


class KimiAdapter(PresetAdapter):
    """Kimi Code over ACP (`kimi acp`), billed to the Kimi Code account `kimi login` signed in."""

    key = "kimi"
    label = "Kimi Code (experimental)"
    default_program = "kimi"
    # No key field: only the stored sign-in is supported until Kimi's own key variable is checked against the CLI.
    config_fields = [
        {"name": "model", "label": "Default model", "advanced": True},
        {"name": "command", "label": "Program path", "advanced": True, "help": "Program only; the ACP arguments are added automatically."},
    ]
    credential_names = ()
    state_dirs = ("~/.kimi-code",)
    setup = {
        "sign_in": "kimi login",
        "docs_url": "https://code.kimi.com",
        "credential": "terminal",
        "notes": [
            "Experimental. Servers enable it with SUPARAGENT_PRESET_ENGINES=kimi; the desktop app uses Settings → Engines. Install Kimi Code from its site, then run `kimi login` in a terminal.",
            "Kimi's auto and yolo modes run commands without asking, so they are never selected: ask and accept-edits use its default mode, plan uses plan.",
        ],
    }

    def validate_config(self, payload, current):
        saved = super().validate_config({**payload, "api_key": None, "clear_api_key": True}, current)
        return {"command": saved["command"], "model": saved["model"], "api_key": None}

    def mode_args(self, ctx, config):
        return ["acp"]

    def child_env(self, config, ctx=None):
        return local_claude_runner.child_env(extra_names=("KIMI_CODE_HOME",))

    def credentials_dir(self, env):
        home = env.get("KIMI_CODE_HOME") or (Path(env.get("HOME") or env.get("USERPROFILE") or Path.home()) / ".kimi-code")
        return Path(home) / "credentials"

    async def signed_in(self, env, config):
        try:
            names = [p for p in self.credentials_dir(env).iterdir() if KIMI_TOKEN_FILE.match(p.name)]
        except OSError:
            return False
        return any(kimi_token_held(p) for p in names)

    def is_auth_error(self, exc):
        return super().is_auth_error(exc) or "kimi login" in str(exc).lower()

    async def configure_session(self, call, session_id, session, ctx):
        # Kimi reports `default` even when its own configuration runs it in yolo, so the mode is always set.
        modes = session.get("modes") if isinstance(session.get("modes"), dict) else {}
        offered = [m.get("id") for m in modes.get("availableModes") or [] if isinstance(m, dict) and isinstance(m.get("id"), str)]
        target = pick_mode(offered, getattr(ctx, "approval_mode", None), KIMI_MODES)
        if not target:
            raise InvalidConfig("The CLI did not offer a mode for this approval level.")
        await call("session/set_mode", {"sessionId": session_id, "modeId": target}, handle_incoming=True)

    async def select_model(self, call, session_id, session, model, effort=None):
        # Kimi ignores -m when it opens an ACP session; the model option selects subscription and configured providers.
        return await select_model_option(call, session_id, session, model, effort)
