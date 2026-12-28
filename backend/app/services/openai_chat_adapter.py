"""An OpenAI-compatible chat endpoint (`POST {base_url}/chat/completions`,
streamed) as a thread engine: a local Ollama, LM Studio or vLLM server, or a
hosted API that speaks the same protocol.

A model that can call functions can use tools: this module runs the loop
(ask the model, put each call to the approval gate, run it, send the result
back) over the tools in chat_tools.py. A server that says it has no tool
support gets a plain chat instead. There is no computer. The engine keeps no
session, so each turn sends the conversation's stored history (user and
assistant messages, newest kept within a size limit; earlier turns' tool calls
are not replayed) with the agent's instructions as the system message.

The endpoint's address and key are saved through the encrypted engine
configuration (app/services/engine_config.py). The key goes only into the
`Authorization` header of requests to that address: it is never logged,
returned by the API, written to an event or put in the decision log, and an
error message from the endpoint has it removed before it is shown.

`OpenRouterAdapter` at the end is a preset of the same engine: OpenRouter's
address filled in, its key required, and OpenRouter's optional app-attribution
headers (sent to openrouter.ai only).
"""

import asyncio
import json
import re
from uuid import uuid4
from urllib.parse import urlsplit

import httpx

from app.core import app_settings
from app.core.logging import get_logger
from app import composio_tools
from app.services import chat_tools, checkback_bridge, chrome_bridge, memory_bridge, pages_bridge
from app.services.claude_adapter import _KINDS
from app.services.local_claude_stream import summarize_tool
from app.services.thread_store import cap_tool_output
from app.services.provider_adapter import (
    Capabilities,
    EngineProbe,
    ModelOption,
    ProviderStatus,
    ALLOW,
    LOST,
    ReplayAborted,
    TurnContext,
    TurnOutcome,
)

logger = get_logger(__name__)

PROBE_TIMEOUT_SECONDS = 5.0
CONNECT_TIMEOUT_SECONDS = 15.0
HISTORY_CHARS = 120_000
MAX_ERROR_CHARS = 500
MAX_MODELS = 200
# One turn's limits, so a model that keeps calling tools cannot run for ever.
MAX_ROUNDS = 64
MAX_CALLS = 200
MAX_SAME_FAILURES = 3
MAX_REVIEWABLE_INPUT_CHARS = 100_000
# What a server says when the model or the server has no function calling.
NO_TOOLS = re.compile(
    r"does not support (?:tools|tool calling|function calling)|(?:tools|tool calling|function calling) (?:is|are) not supported"
    r"|(?:unsupported|unknown|unrecognized) (?:parameter|field):?\s*['\"]?tools", re.IGNORECASE)
UNREADABLE_CALL = ("Your last tool call could not be read, so nothing ran. Call the tool again with valid JSON "
                   "arguments, using only the tools you were given.")
DENIED = "The person did not allow this call. Do not try it again; say what you could not do."

NOT_CONFIGURED = "Set the endpoint's address (and key, if it needs one) in Settings → Engines."

OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
OPENROUTER_HOST = "openrouter.ai"
# OpenRouter's optional app attribution (its public app rankings).
OPENROUTER_ATTRIBUTION = {"HTTP-Referer": "https://github.com/Anil-matcha/suparagent", "X-Title": "Suparagent"}


class InvalidConfig(ValueError):
    pass


def check_base_url(value) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InvalidConfig("Give the endpoint's address, for example http://127.0.0.1:11434/v1.")
    url = value.strip().rstrip("/")
    if len(url) > 500 or any(ord(c) < 33 for c in url):
        raise InvalidConfig("The address must be one URL without spaces.")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise InvalidConfig("The address must start with http:// or https://.")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise InvalidConfig("Put the key in the key field, not in the address; no query or fragment.")
    return url


def redact(text: str, secret: str | None) -> str:
    if secret and secret in text:
        text = text.replace(secret, "[redacted]")
    return text


def chat_messages(items: list[dict], instructions: str | None) -> list[dict]:
    """The stored history as chat messages, oldest dropped past the limit."""
    messages = []
    for item in items:
        role, text = item.get("role"), item.get("text")
        if role in ("user", "assistant") and isinstance(text, str) and text.strip():
            messages.append({"role": role, "content": text})
    total = 0
    kept: list[dict] = []
    for message in reversed(messages):
        total += len(message["content"])
        if kept and total > HISTORY_CHARS:
            break
        kept.append(message)
    kept.reverse()
    # A chat starts with the person: an orphaned assistant reply goes.
    while kept and kept[0]["role"] != "user":
        kept.pop(0)
    if instructions:
        kept.insert(0, {"role": "system", "content": instructions})
    return kept


class OpenAIChatAdapter:
    config_fields = [
        {"name": "base_url", "label": "Base URL", "kind": "url", "required": True,
         "placeholder": "https://api.example.com/v1"},
        {"name": "model", "label": "Default model", "placeholder": "Use endpoint default"},
        {"name": "api_key", "label": "API key", "kind": "secret",
         "help": "Encrypted at rest. Leave empty to keep the saved key for this address."},
    ]
    setup = {
        "credential": "api_key",
        "notes": ["Changing the address drops the saved key unless you enter it again.",
                  "Agents can use tools when the model supports function calling."],
    }
    key = "openai_compat"
    label = "OpenAI-compatible"
    kind = "api"
    capabilities = Capabilities(
        tools=True, approvals=True, mcp=True, images=False, resume=True, computers=False, connected_apps=True
    )
    # The most tools one request may carry, for a service that limits them.
    max_tools: int | None = None
    # A turn marked no_tools is offered none, so it is safe for words of people who are not the owner.
    honors_no_tools = True
    models: list[ModelOption] = []
    custom_models = True
    needs_config = True
    max_models = MAX_MODELS
    # No session: every turn replays the stored conversation, folded when it
    # outgrows the budget (context_compaction.py). `context_tokens` in the
    # saved configuration (the model's context window) sets the budget.
    replays_history = True
    compact_at_tokens = 24_000
    # What status, probe and a turn say while nothing usable is saved.
    not_configured = NOT_CONFIGURED

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.config: dict | None = None
        # Tests pass a mock transport; real runs use the network.
        self._transport = transport

    def new_session_id(self) -> None:
        return None

    def _client(self, timeout: httpx.Timeout) -> httpx.AsyncClient:
        return httpx.AsyncClient(timeout=timeout, transport=self._transport, follow_redirects=False)

    # -- configuration --------------------------------------------------------------

    def validate_config(self, payload: dict, current: dict | None) -> dict:
        current = current or {}
        config = {"base_url": check_base_url(payload.get("base_url"))}
        model = payload.get("model")
        if model is not None and not isinstance(model, str):
            raise InvalidConfig("The default model must be text.")
        if model and model.strip():
            from app.services.engine_registry import InvalidModel, check_model_id

            try:
                check_model_id(model.strip())
            except InvalidModel as exc:
                raise InvalidConfig(str(exc)) from None
            config["model"] = model.strip()
        window = payload.get("context_tokens")
        if window is not None:
            if isinstance(window, bool) or not isinstance(window, int) or not 1_024 <= window <= 10_000_000:
                raise InvalidConfig("The context window must be a whole number of tokens from 1024 to 10000000.")
            config["context_tokens"] = window
        key = payload.get("api_key")
        if payload.get("clear_api_key"):
            pass
        elif isinstance(key, str) and key.strip():
            if len(key) > 4096 or any(ord(c) < 33 for c in key.strip()):
                raise InvalidConfig("The key must be one line without spaces.")
            config["api_key"] = key.strip()
        elif current.get("api_key") and current.get("base_url") == config["base_url"]:
            # Kept only for the same address: a key is never sent somewhere new
            # without being given again.
            config["api_key"] = current["api_key"]
        return config

    def public_config(self, config: dict | None) -> dict | None:
        if not config:
            return None
        public = {
            "base_url": config.get("base_url"),
            "model": config.get("model"),
            "has_api_key": bool(config.get("api_key")),
        }
        if config.get("context_tokens"):
            public["context_tokens"] = config["context_tokens"]
        return public

    def _headers(self, config: dict) -> dict:
        headers = {"Accept": "application/json"}
        if config.get("api_key"):
            headers["Authorization"] = f"Bearer {config['api_key']}"
        return headers

    # -- status --------------------------------------------------------------------------

    async def status(self) -> ProviderStatus:
        config = self.config or {}
        if not config.get("base_url"):
            return ProviderStatus(ready=False, error=self.not_configured, installed=False)
        return ProviderStatus(ready=True, installed=True)

    async def probe(self) -> EngineProbe:
        config = self.config or {}
        base = config.get("base_url")
        if not base:
            return EngineProbe(installed=False, ready=False, reason=self.not_configured)
        default = config.get("model")
        try:
            async with self._client(httpx.Timeout(PROBE_TIMEOUT_SECONDS)) as client:
                response = await client.get(f"{base}/models", headers=self._headers(config))
        except httpx.HTTPError as exc:
            return EngineProbe(
                installed=True, ready=False,
                reason=f"The endpoint did not answer ({exc.__class__.__name__}).",
                models=[ModelOption(default, default, True)] if default else None,
            )
        if response.status_code in (401, 403):
            return EngineProbe(installed=True, ready=False, signed_in=False, reason="The endpoint refused the key.")
        models: list[ModelOption] = []
        if response.status_code == 200:
            try:
                data = response.json().get("data")
            except (ValueError, AttributeError):
                data = None
            for item in (data if isinstance(data, list) else [])[:self.max_models]:
                if isinstance(item, dict) and isinstance(item.get("id"), str):
                    mid = item["id"]
                    is_reasoning = any(p in mid.lower() for p in ("o1", "o3-mini", "o3", "o4", "r1"))
                    efforts = ("low", "medium", "high") if is_reasoning else ()
                    models.append(
                        ModelOption(
                            mid,
                            mid,
                            mid == default,
                            default_reasoning_effort="medium" if is_reasoning else None,
                            supported_reasoning_efforts=efforts,
                            reasoning_effort_configurable=bool(efforts),
                        )
                    )
        if default and default not in {m.id for m in models}:
            is_def_reasoning = any(p in default.lower() for p in ("o1", "o3-mini", "o3", "o4", "r1"))
            def_efforts = ("low", "medium", "high") if is_def_reasoning else ()
            models.insert(
                0,
                ModelOption(
                    default,
                    default,
                    True,
                    default_reasoning_effort="medium" if is_def_reasoning else None,
                    supported_reasoning_efforts=def_efforts,
                    reasoning_effort_configurable=bool(def_efforts),
                ),
            )
        return EngineProbe(
            installed=True, ready=True, signed_in=True if config.get("api_key") else None, models=models or None
        )

    # -- a turn ----------------------------------------------------------------------------

    async def generate_text(
        self, prompt: str, *, config: dict | None = None, model: str | None = None, timeout: float = 60,
        on_usage=None,
    ) -> str:
        """One quick answer to `prompt` for background work (memory upkeep):
        a single non-streamed request to the same endpoint and key as the
        agent's own turns. Raises RuntimeError when it fails."""
        config = config or self.config or {}
        base = config.get("base_url")
        model = model or config.get("model")
        if not base or not model:
            raise RuntimeError("This endpoint has no address or model for a background call.")
        body = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": False}
        try:
            async with self._client(httpx.Timeout(timeout, connect=CONNECT_TIMEOUT_SECONDS)) as client:
                response = await client.post(f"{base}/chat/completions", headers=self._headers(config), json=body)
            if response.status_code != 200:
                raise RuntimeError(f"The endpoint refused the background call ({response.status_code}).")
            answer = response.json()
            usage = answer.get("usage")
            if on_usage is not None and isinstance(usage, dict):
                on_usage({
                    ours: usage[theirs]
                    for theirs, ours in (("prompt_tokens", "input_tokens"), ("completion_tokens", "output_tokens"))
                    if isinstance(usage.get(theirs), int)
                })
            choices = answer.get("choices") or []
            text = ((choices[0] or {}).get("message") or {}).get("content") if choices else None
        except (httpx.HTTPError, ValueError, AttributeError, TypeError) as exc:
            raise RuntimeError(f"The background call failed ({exc.__class__.__name__}).") from None
        if not isinstance(text, str) or not text.strip():
            raise RuntimeError("The endpoint gave no answer for the background call.")
        return text

    async def run_turn(self, ctx: TurnContext, sink, gate) -> TurnOutcome:
        config = ctx.engine_config or self.config or {}
        base = config.get("base_url")
        if not base:
            return TurnOutcome("failed", error=self.not_configured, error_code="engine_not_configured")
        if ctx.computer is not None:
            return TurnOutcome(
                "failed", error="This engine cannot use an agent computer.", error_code="engine_without_computers"
            )
        model = ctx.model or config.get("model")
        if not model:
            return TurnOutcome(
                "failed", error="Choose a model for this endpoint (on the agent, the conversation, or the engine).",
                error_code="no_model",
            )
        secret = config.get("api_key")
        try:
            history = await ctx.history()
        except ReplayAborted:
            return TurnOutcome(
                "failed", error="The run was stopped because it no longer owns its turn.", error_code="lost", model=model
            )
        loop = asyncio.get_running_loop()
        toolbox = chat_tools.Toolbox()
        state = {"text": "", "usage": {}, "error": None, "code": None}

        async def converse() -> str | None:
            servers, notes = self._tool_servers(ctx) if self.capabilities.tools else ({}, [])
            if self.capabilities.tools and not ctx.no_tools:
                await toolbox.open(ctx, servers)
            if toolbox.workspace is not None:
                notes.append(f"Your workspace folder is {toolbox.workspace}. Relative paths start there.")
            system = "\n\n".join(part for part in [ctx.instructions, *(notes if toolbox.specs else [])] if part)
            messages = chat_messages(history, system or None)
            # The stored message is what the person typed; the engine gets the
            # turn's prompt (attached text files, recalled passages).
            if not messages or messages[-1].get("role") != "user":
                messages.append({"role": "user", "content": ctx.prompt})
            else:
                messages[-1] = {"role": "user", "content": ctx.prompt}
            return await self._loop(ctx, sink, gate, config, model, messages, toolbox, state)

        task = asyncio.create_task(converse())
        ctx.on_abort(lambda: loop.call_soon_threadsafe(task.cancel))
        result = None
        try:
            result = await task
        except asyncio.CancelledError:
            if not ctx.aborted:
                task.cancel()
                raise
        except httpx.TimeoutException:
            state["error"], state["code"] = (
                f"Timed out after {app_settings.get('LOCAL_TASK_TIMEOUT_SECONDS')} seconds", "timeout"
            )
        except httpx.HTTPError as exc:
            state["error"] = f"The endpoint could not be reached ({exc.__class__.__name__})."
            state["code"] = "endpoint_unreachable"
        finally:
            await toolbox.close()

        partial = state["text"] or None
        usage = state["usage"] or None
        if ctx.aborted or state["code"] == "lost":
            return TurnOutcome(
                "failed", error="The run was stopped because it no longer owns its turn.", error_code="lost",
                model=model, usage=usage, partial_text=partial,
            )
        if state["error"]:
            return TurnOutcome(
                "failed", error=state["error"], error_code=state["code"], model=model,
                usage=usage, partial_text=partial,
            )
        return TurnOutcome("succeeded", result=result, model=model, usage=usage)

    def _tool_servers(self, ctx: TurnContext) -> tuple[dict, list[str]]:
        """The app's MCP servers this turn was given, and what the model is told about them."""
        servers, notes = {}, []
        for name, launch, note in (
            ("team", ctx.team_launch, None),
            ("memory", ctx.memory_launch, memory_bridge.TOOL_NOTE),
            ("pages", ctx.pages_launch, pages_bridge.TOOL_NOTE),
            ("checkback", ctx.checkback_launch, checkback_bridge.TOOL_NOTE),
            (chrome_bridge.SERVER, ctx.chrome_launch, chrome_bridge.TOOL_NOTE),
            ("data", ctx.data_launch, ctx.data_prompt_note),
            ("composio", ctx.composio_launch,
             composio_tools.tool_note(ctx.composio_apps or {}, ctx.composio_connect) if ctx.composio_launch else None),
            ("community", ctx.community_launch, ctx.community_prompt_note),
        ):
            if launch is not None:
                servers[name] = launch
                if note:
                    notes.append(note)
        return servers, notes

    async def _ask_model(self, ctx, sink, config, body: dict, state: dict) -> dict:
        """One streamed request. Returns {text, calls, finish}; a failure is
        left in `state`, with `no_tools` when the server refused the tools."""
        base, secret = config["base_url"], config.get("api_key")
        max_text = app_settings.get("LOCAL_MAX_OUTPUT_BYTES")
        task_timeout = app_settings.get("LOCAL_TASK_TIMEOUT_SECONDS")
        timeout = httpx.Timeout(task_timeout or None, connect=CONNECT_TIMEOUT_SECONDS)
        reply = {"text": "", "calls": {}, "finish": None, "no_tools": False}
        shown = 0

        def show(final: bool = False) -> None:
            # A call written as text is held back, not typed out to the person.
            nonlocal shown
            text, end = reply["text"], len(reply["text"])
            if "tools" in body and not final:
                marker = text.find("<tool_call>")
                if text.lstrip().startswith(("{", "```json")):
                    end = 0
                elif marker != -1:
                    end = marker
                else:
                    end -= next((n for n in range(10, 0, -1) if text.endswith("<tool_call>"[:n])), 0)
            if end > shown and not sink.lost:
                sink.delta(text[shown:end])
                shown = end

        async with self._client(timeout) as client:
            async with client.stream(
                "POST", f"{base}/chat/completions", headers=self._headers(config), json=body
            ) as response:
                if response.status_code != 200:
                    raw = (await response.aread())[:4000].decode("utf-8", errors="replace")
                    if "tools" in body and response.status_code in (400, 422) and NO_TOOLS.search(raw):
                        reply["no_tools"] = True
                        return reply
                    state["error"] = _error_text(response.status_code, raw, secret)
                    state["code"] = "endpoint_refused" if response.status_code in (401, 403) else "endpoint_error"
                    return reply
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        continue
                    if isinstance(chunk.get("error"), (dict, str)):
                        err = chunk["error"]
                        message = err.get("message") if isinstance(err, dict) else err
                        state["error"] = redact(str(message), secret)[:MAX_ERROR_CHARS]
                        state["code"] = "endpoint_error"
                        return reply
                    usage = chunk.get("usage")
                    if isinstance(usage, dict):
                        for theirs, ours in (("prompt_tokens", "input_tokens"), ("completion_tokens", "output_tokens")):
                            if isinstance(usage.get(theirs), int):
                                state["usage"][ours] = state["usage"].get(ours, 0) + usage[theirs]
                    for choice in chunk.get("choices") or []:
                        if not isinstance(choice, dict):
                            continue
                        delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
                        piece = delta.get("content")
                        if isinstance(piece, str) and piece:
                            reply["text"] += piece
                            state["text"] = reply["text"]
                            if len(reply["text"].encode("utf-8")) > max_text:
                                state["error"] = "The endpoint produced more output than allowed"
                                state["code"] = "output_too_large"
                                return reply
                            show()
                        _collect_calls(reply["calls"], delta.get("tool_calls"))
                        if choice.get("finish_reason"):
                            reply["finish"] = choice["finish_reason"]
        calls = [reply["calls"][k] for k in sorted(reply["calls"])]
        # A reply cut off at the length limit may hold half a call, which must not run.
        if not calls and "tools" in body and reply["finish"] != "length":
            names = {spec["function"]["name"] for spec in body["tools"]}
            calls, said = chat_tools.text_tool_calls(reply["text"], names)
            if calls:
                reply["text"] = said
        reply["calls"] = calls
        if not calls:
            show(final=True)
        return reply

    async def _loop(self, ctx, sink, gate, config, model, messages, toolbox, state) -> str | None:
        # The workspace tools come first, so a limit drops app tools before them.
        specs = toolbox.specs[: self.max_tools]
        seen: set[str] = set()
        failures: dict[tuple[str, str], int] = {}
        asked_again = False
        made = 0

        def fail(error: str, code: str) -> None:
            state["error"], state["code"] = error, code

        for _ in range(MAX_ROUNDS):
            body = {"model": model, "messages": messages, "stream": True, "stream_options": {"include_usage": True}}
            if ctx.effort:
                body["reasoning_effort"] = ctx.effort.lower()
            if specs:
                body["tools"] = specs
            state["text"] = ""
            reply = await self._ask_model(ctx, sink, config, body, state)
            if reply["no_tools"]:
                specs = []  # nothing ran: the server refused the whole request
                continue
            if state["error"]:
                return None
            text, calls, finish = reply["text"], reply["calls"], reply["finish"]
            state["text"] = ""
            if text.strip():
                await sink.emit("assistant.message", {"text": text})
            if finish == "length":
                state["text"] = ""
                return fail("The answer was cut off at the model's length limit.", "length")
            if not calls:
                if specs and "<tool_call>" in text and not asked_again:
                    asked_again = True
                    messages += [{"role": "assistant", "content": text}, {"role": "user", "content": UNREADABLE_CALL}]
                    continue
                return text
            made += len(calls)
            if made > MAX_CALLS:
                return fail(f"Stopped after {MAX_CALLS} tool calls. The earlier steps already ran.", "tool_limit")
            for call in calls:
                if not call["id"] or call["id"] in seen:
                    call["id"] = f"call_{uuid4().hex}"
                seen.add(call["id"])
            messages.append({"role": "assistant", "content": text or None, "tool_calls": calls})
            for call in calls:
                name = call["function"]["name"]
                key = (name, call["function"]["arguments"])
                outcome = await self._run_call(ctx, sink, gate, toolbox, call, config.get("api_key"))
                if outcome is None:
                    return fail("The run was stopped because it no longer owns its turn.", "lost")
                output, ok = outcome
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": output})
                failures[key] = 0 if ok else failures.get(key, 0) + 1
                if failures[key] >= MAX_SAME_FAILURES:
                    return fail(f"Stopped: the model repeated a failing {name} call {MAX_SAME_FAILURES} times.", "tool_error")
        return fail(f"Stopped after {MAX_ROUNDS} steps. The earlier steps already ran.", "tool_limit")

    async def _run_call(self, ctx, sink, gate, toolbox, call: dict, secret) -> tuple[str, bool] | None:
        """(what the model is told, whether it worked), or None when the run lost its turn."""
        name = call["function"]["name"]
        try:
            arguments = json.loads(call["function"]["arguments"] or "{}")
        except ValueError:
            arguments = None
        known = name in toolbox and isinstance(arguments, dict)
        if known:
            try:
                arguments = toolbox.absolute(name, arguments)
            except (OSError, ValueError, RuntimeError):
                known = False
        shown = arguments if isinstance(arguments, dict) else {}
        bridge = ctx.community_bridge
        summary = (bridge.approval_summary(name.removeprefix("mcp__community__"), shown)
                   if name.startswith("mcp__community__") and bridge is not None else summarize_tool(name, shown))
        if not await sink.emit("tool.started", {"call_id": call["id"], "name": name, "summary": summary, "input": shown}):
            return None
        if not known:
            output, ok = "There is no such tool, or its arguments are not a JSON object.", False
        elif len(call["function"]["arguments"]) > MAX_REVIEWABLE_INPUT_CHARS:
            output, ok = "The input is too large to show a person, so the call was not made.", False
        else:
            handle = await gate.open(
                request_id=f"chat-{uuid4().hex}", tool=name, input=arguments, summary=summary, kind=_KINDS.get(name, "other"))
            if handle is None:
                return None
            handle.tool = name
            decision = await gate.decide(handle)
            if decision.kind == LOST:
                return None
            if decision.kind == ALLOW:
                output, ok = await toolbox.call(name, arguments)
            else:
                output, ok = decision.message or DENIED, False
        output = redact(output, secret)
        stored, truncated = cap_tool_output(output)
        await sink.emit("tool.completed", {"call_id": call["id"], "ok": ok, "output": stored, "truncated": truncated})
        return output, ok


def _collect_calls(calls: dict, deltas) -> None:
    """Join the pieces of streamed tool calls. Gemini sends whole calls with no index."""
    for delta in deltas if isinstance(deltas, list) else []:
        if not isinstance(delta, dict):
            continue
        index = delta.get("index")
        if not isinstance(index, int):
            same = [k for k, c in calls.items() if c["id"] == delta.get("id")]
            index = same[0] if same else len(calls)
        if index not in calls and len(calls) >= 32:
            continue
        call = calls.setdefault(index, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
        if isinstance(delta.get("id"), str) and delta["id"]:
            call["id"] = delta["id"]
        function = delta.get("function") if isinstance(delta.get("function"), dict) else {}
        for field in ("name", "arguments"):
            piece = function.get(field)
            if isinstance(piece, str) and len(call["function"][field]) + len(piece) <= 256_000:
                call["function"][field] += piece


def _error_text(status: int, body: str, secret: str | None) -> str:
    message = body
    try:
        parsed = json.loads(body)
        err = parsed.get("error") if isinstance(parsed, dict) else None
        if isinstance(err, dict) and isinstance(err.get("message"), str):
            message = err["message"]
        elif isinstance(err, str):
            message = err
    except ValueError:
        pass
    message = redact(" ".join(message.split()), secret)[:MAX_ERROR_CHARS]
    return f"The endpoint answered {status}: {message}" if message else f"The endpoint answered {status}."


class OpenRouterAdapter(OpenAIChatAdapter):
    preset = True
    config_fields = [
        {"name": "api_key", "label": "OpenRouter API key", "kind": "secret", "required": True},
        {"name": "model", "label": "Default model", "placeholder": "provider/model"},
    ]
    setup = {
        "credential": "api_key", "docs_url": "https://openrouter.ai/keys",
        "notes": ["Create an OpenRouter key and save it here. Agents can use tools when the model supports function calling.",
                  "Requests go to OpenRouter and its model providers. Check their data policies before sending private content."],
    }
    """OpenRouter (https://openrouter.ai) as a preset of the OpenAI-compatible
    engine: its own saved configuration (`engine:openrouter`), so it can sit
    beside a local endpoint. The address defaults to OpenRouter's, a key is
    required, and models are OpenRouter ids such as `openai/gpt-4o-mini` or
    `meta-llama/llama-3.3-70b-instruct:free`. Requests to openrouter.ai
    itself also carry OpenRouter's optional app-attribution headers, which tell
    OpenRouter this account's traffic comes from Suparagent; another address (a
    proxy) never gets them."""

    key = "openrouter"
    label = "OpenRouter"
    max_models = 600
    not_configured = "Add your OpenRouter API key in Settings → Engines."

    def validate_config(self, payload: dict, current: dict | None) -> dict:
        base = payload.get("base_url")
        if base and base.strip().rstrip("/") != OPENROUTER_BASE_URL:
            raise InvalidConfig("OpenRouter uses its fixed address. Use the OpenAI-compatible engine for a proxy.")
        payload = {**payload, "base_url": OPENROUTER_BASE_URL}
        config = super().validate_config(payload, current)
        if not config.get("api_key"):
            raise InvalidConfig("Give your OpenRouter API key (openrouter.ai → Keys).")
        return config

    def _headers(self, config: dict) -> dict:
        headers = super()._headers(config)
        if urlsplit(config.get("base_url") or "").hostname == OPENROUTER_HOST:
            headers.update(OPENROUTER_ATTRIBUTION)
        return headers

    async def status(self) -> ProviderStatus:
        probe = await self.probe()
        return ProviderStatus(ready=probe.ready, error=probe.reason, installed=probe.installed, signed_in=probe.signed_in)

    async def probe(self) -> EngineProbe:
        return await self._probe_config(self.config or {})

    async def _probe_config(self, config: dict) -> EngineProbe:
        if not config.get("api_key"):
            return EngineProbe(installed=False, ready=False, reason=self.not_configured)
        if config.get("base_url", OPENROUTER_BASE_URL) != OPENROUTER_BASE_URL:
            return EngineProbe(installed=True, ready=False, reason="Use the OpenAI-compatible engine for a proxy, or save your OpenRouter settings again.")
        try:
            async with self._client(httpx.Timeout(PROBE_TIMEOUT_SECONDS)) as client:
                response = await client.get(f"{OPENROUTER_BASE_URL}/key", headers=self._headers(config))
                if response.status_code in (401, 403):
                    return EngineProbe(installed=True, ready=False, signed_in=False, reason="OpenRouter refused the key. Save a valid key in Settings → Engines.")
                if response.status_code != 200:
                    return EngineProbe(installed=True, ready=False, reason=f"OpenRouter key check answered {response.status_code}. Try again later.")
                try:
                    key_data = response.json().get("data")
                except (ValueError, AttributeError):
                    key_data = None
                if not isinstance(key_data, dict):
                    return EngineProbe(installed=True, ready=False, reason="OpenRouter returned an unreadable key check. Try again later.")
                # A failed catalog must not turn a valid key into a signed-out
                # account. A saved or explicitly chosen model still works.
                try:
                    catalog = await client.get(f"{OPENROUTER_BASE_URL}/models", headers=self._headers(config))
                    data = catalog.json().get("data") if catalog.status_code == 200 else []
                except (httpx.HTTPError, ValueError, AttributeError):
                    data = []
        except httpx.HTTPError as exc:
            return EngineProbe(installed=True, ready=False, reason=f"OpenRouter did not answer ({exc.__class__.__name__}).")
        entries = []
        for item in data if isinstance(data, list) else []:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                continue
            pricing = item.get("pricing")
            free = item["id"].endswith(":free") or (
                isinstance(pricing, dict) and str(pricing.get("prompt")) == "0" and str(pricing.get("completion")) == "0"
            )
            tools = "tools" in (item.get("supported_parameters") or [])
            entries.append((item["id"], free, tools))
        entries.sort(key=lambda item: (not item[1], not item[2], item[0]))
        entries = entries[:self.max_models]
        default = config.get("model")
        if not default and key_data.get("is_free_tier") is True:
            default = next((model for model, free, _ in entries if free), None)
        models = []
        for model, free, _ in entries:
            is_reasoning = any(p in model.lower() for p in ("o1", "o3-mini", "o3", "o4", "r1"))
            efforts = ("low", "medium", "high") if is_reasoning else ()
            models.append(
                ModelOption(
                    model,
                    model + (" (free)" if free else ""),
                    model == default,
                    default_reasoning_effort="medium" if is_reasoning else None,
                    supported_reasoning_efforts=efforts,
                    reasoning_effort_configurable=bool(efforts),
                )
            )
        if default and default not in {m.id for m in models}:
            is_def_reasoning = any(p in default.lower() for p in ("o1", "o3-mini", "o3", "o4", "r1"))
            def_efforts = ("low", "medium", "high") if is_def_reasoning else ()
            models.insert(
                0,
                ModelOption(
                    default,
                    default,
                    True,
                    default_reasoning_effort="medium" if is_def_reasoning else None,
                    supported_reasoning_efforts=def_efforts,
                    reasoning_effort_configurable=bool(def_efforts),
                ),
            )
        return EngineProbe(installed=True, ready=True, signed_in=True, models=models or None)

    async def run_turn(self, ctx: TurnContext, sink, gate) -> TurnOutcome:
        config = ctx.engine_config or self.config or {}
        if not config.get("api_key") or config.get("base_url", OPENROUTER_BASE_URL) != OPENROUTER_BASE_URL:
            return TurnOutcome("failed", error="Save your OpenRouter key in Settings → Engines. For a proxy use the OpenAI-compatible engine.", error_code="engine_not_configured")
        if not ctx.model and not config.get("model"):
            probe = await self._probe_config(config)
            ctx.model = next((model.id for model in probe.models or [] if model.default), None)
        return await super().run_turn(ctx, sink, gate)


MUAPI_CHAT_BASE_URL = "https://api.muapi.ai/v1"
MUAPI_MODELS_URL = "https://api.muapi.ai/openai/v1/models"
MUAPI_HOST = "api.muapi.ai"
MUAPI_CREDENTIAL = "integration:muapi:data-api"
# The default is `sol`, not `luna`: on 2026-11-25 luna sometimes (about 2 runs in 10)
# ended a long answer with made-up interactive-card code even with the note below;
# sol and terra showed none in 7 runs each. Luna stays in the list.
MUAPI_FIRST_MODEL = "gpt-5-6-sol"
# MuAPI's gpt models sometimes end a long answer with made-up interactive-card
# code (`<radio-group>`, `{#each}`, `GenUI.issueNewTurn`) that shows as raw text.
# Found on 2026-11-25 with gpt-5-6-luna; this line stopped it in 3 of 3 runs.
MUAPI_PLAIN_TEXT_NOTE = (
    "Reply in plain Markdown text only. Never output HTML, JSX, Svelte or other template or widget code, "
    "interactive forms, buttons or components."
)


class MuapiChatAdapter(OpenAIChatAdapter):
    """MuAPI (https://muapi.ai) chat models as a preset of the OpenAI-compatible
    engine. MuAPI splits its routes: the model list is under `/openai/v1` and
    chat is under `/v1`, so the generic engine cannot be pointed at one
    address. The key is the one saved under Settings → Integrations, read when
    a turn or probe starts and never copied into this engine's own saved
    configuration. It is sent only to api.muapi.ai. Tools work as on the other
    OpenAI-compatible engines. MuAPI's `gpt-` models are listed first; the many
    community models it also lists follow, marked as such."""

    preset = True
    config_fields = [
        {"name": "model", "label": "Default model", "placeholder": MUAPI_FIRST_MODEL},
    ]
    setup = {
        "credential": "none",
        "notes": ["Uses the MuAPI key saved under Settings → Integrations. Agents can use tools with models that support function calling.",
                  "Requests go to MuAPI and are billed by MuAPI. Check its data policy before sending private content."],
    }
    key = "muapi"
    # MuAPI's limit (its /v1/chat/completions refuses a longer list). A model of MuAPI's without tool
    # calling says so, and the turn goes on as a plain chat.
    max_tools = 64
    label = "MuAPI"
    max_models = 200
    not_configured = "Save your MuAPI key in Settings → Integrations."

    @staticmethod
    async def complete_config(db, owner_id: str, config: dict | None) -> dict:
        """The saved configuration with the Integrations key added, and the
        fixed address. Returned fresh each time; nothing here is saved."""
        from app.services import user_credential_service

        completed = {k: v for k, v in (config or {}).items() if k != "api_key"}
        completed["base_url"] = MUAPI_CHAT_BASE_URL
        try:
            found = await user_credential_service.get_decrypted(db, owner_id, MUAPI_CREDENTIAL)
            value = json.loads(found[0]) if found else None
        except Exception:  # noqa: BLE001  (a damaged credential reads as no key)
            value = None
        if isinstance(value, str) and value:
            completed["api_key"] = value
        return completed

    def validate_config(self, payload: dict, current: dict | None) -> dict:
        # Only the default model (and context budget) is saved; the address is
        # fixed and the key always comes from Integrations.
        saved = super().validate_config(
            {"base_url": MUAPI_CHAT_BASE_URL, "model": payload.get("model"),
             "context_tokens": payload.get("context_tokens")}, None)
        saved.pop("api_key", None)
        return saved

    def public_config(self, config: dict | None) -> dict | None:
        config = config or {}
        public = {"base_url": MUAPI_CHAT_BASE_URL, "model": config.get("model"),
                  "has_api_key": bool(config.get("api_key"))}
        if config.get("context_tokens"):
            public["context_tokens"] = config["context_tokens"]
        return public

    def _headers(self, config: dict) -> dict:
        headers = {"Accept": "application/json"}
        if config.get("api_key") and urlsplit(config.get("base_url") or "").hostname == MUAPI_HOST:
            headers["Authorization"] = f"Bearer {config['api_key']}"
            headers["x-api-key"] = config["api_key"]
        return headers

    async def status(self) -> ProviderStatus:
        probe = await self.probe()
        return ProviderStatus(ready=probe.ready, error=probe.reason, installed=probe.installed, signed_in=probe.signed_in)

    async def probe(self) -> EngineProbe:
        config = self.config or {}
        if not config.get("api_key"):
            return EngineProbe(installed=False, ready=False, reason=self.not_configured)
        default = config.get("model")
        try:
            async with self._client(httpx.Timeout(PROBE_TIMEOUT_SECONDS)) as client:
                response = await client.get(MUAPI_MODELS_URL, headers=self._headers(config))
        except httpx.HTTPError as exc:
            return EngineProbe(installed=True, ready=False, reason=f"MuAPI did not answer ({exc.__class__.__name__}).")
        if response.status_code in (401, 403):
            return EngineProbe(installed=True, ready=False, signed_in=False,
                               reason="MuAPI refused the key. Save a valid key in Settings → Integrations.")
        if response.status_code != 200:
            return EngineProbe(installed=True, ready=False,
                               reason=f"MuAPI's model list answered {response.status_code}. Try again later.")
        try:
            data = response.json().get("data")
        except (ValueError, AttributeError):
            data = None
        ids = [item["id"] for item in (data if isinstance(data, list) else [])
               if isinstance(item, dict) and isinstance(item.get("id"), str)]
        ids.sort(key=lambda mid: (not mid.startswith("gpt-"), mid))
        ids = ids[:self.max_models]
        if not default:
            default = MUAPI_FIRST_MODEL if MUAPI_FIRST_MODEL in ids else next((m for m in ids if m.startswith("gpt-")), None)
        models = [ModelOption(mid, mid if mid.startswith("gpt-") else f"{mid} (community)", mid == default) for mid in ids]
        if default and default not in ids:
            models.insert(0, ModelOption(default, default, True))
        return EngineProbe(installed=True, ready=True, signed_in=True, models=models or None)

    async def run_turn(self, ctx: TurnContext, sink, gate) -> TurnOutcome:
        config = ctx.engine_config or self.config or {}
        if not config.get("api_key"):
            return TurnOutcome("failed", error=self.not_configured, error_code="engine_not_configured")
        if not ctx.model and not config.get("model"):
            probe = await self.probe()
            ctx.model = next((model.id for model in probe.models or [] if model.default), None)
        ctx.instructions = "\n\n".join(part for part in (ctx.instructions, MUAPI_PLAIN_TEXT_NOTE) if part)
        return await super().run_turn(ctx, sink, gate)
