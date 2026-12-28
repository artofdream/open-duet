# Engines

Suparagent runs a conversation's turns on an **engine**: the program or service
that writes the answer and, for some engines, runs tools. Every engine sits
behind one adapter contract, so the thread runtime, approvals, events and the
UI do not know which engine they are talking to.

| Engine id | Label | Kind | What it drives |
|---|---|---|---|
| `claude` | Claude | cli | your own `claude` CLI (stream-json both ways) |
| `codex` | Codex | cli | your own `codex` CLI over `codex app-server` (JSON-RPC on stdio) |
| `gemini` | Gemini CLI | acp | Gemini CLI with engine-scoped credentials and model selection |
| `antigravity` | Google Gemini (Antigravity) | acp | official managed Google runtime, isolated personal account OAuth and account model catalog |
| `cursor` | Cursor | acp | Cursor CLI, with a live model catalog |
| `opencode` | OpenCode (experimental, opt-in) | acp | OpenCode CLI; real permission override proof pending |
| `copilot` | GitHub Copilot (experimental, opt-in) | acp | GitHub Copilot CLI over `copilot --acp --stdio`; wire contract checked against a synthetic agent only |
| `vibe` | Mistral Vibe (experimental, opt-in) | acp | Mistral Vibe CLI (`vibe-acp`); wire contract checked against a synthetic agent only |
| `devin` | Devin (experimental, opt-in) | acp | Devin CLI over `devin acp`; wire contract checked against a synthetic agent only |
| `kimi` | Kimi Code (experimental, opt-in) | acp | Kimi Code CLI over `kimi acp`; wire contract checked against a synthetic agent only |
| `acp` | ACP agent | acp | any agent CLI that speaks the Agent Client Protocol, from a saved command |
| `openai_compat` | OpenAI-compatible | api | `POST {base_url}/chat/completions`, streamed (Ollama, LM Studio, vLLM, hosted APIs) |
| `openrouter` | OpenRouter | api | the OpenAI-compatible engine preset for `https://openrouter.ai/api/v1` |
| `muapi` | MuAPI | api | the OpenAI-compatible engine preset for MuAPI's chat models; uses the key saved under Settings → Integrations |

## Choose and configure an engine

Open **Settings → Engines** in the web UI or desktop app. **Check again**
checks installation, login and endpoint readiness. An unavailable engine shows
its reason without blocking the others. Settings offers Claude browser sign-in
and Codex device-code sign-in. Antigravity has its own install
and Google sign-in controls below.

For Claude and Codex, **Sign out** asks for confirmation before running the
installed CLI's logout command. It affects the server's shared CLI account,
including CLI use outside this app. Stop all active conversations first:
account removal refuses running or starting turns, and new turns refuse while
sign-out is pending. Pending sign-in also blocks sign-out for the same account
folder. The CLI must confirm that it is signed out; an environment API key can
keep it connected and cause an unconfirmed result. No raw CLI output is shown.

To switch accounts, sign out explicitly, then use the existing sign-in button.
There is one shared account per CLI, with no named-account selector. Existing
provider sessions may need a new conversation after changing accounts. Real
account switching, Windows and installed-app behavior have not been qualified.

For ACP, save the command and optional display name. For an OpenAI-compatible
endpoint, save its base URL (including `/v1` when required), optional default
model and optional API key. Configuration is encrypted at rest. A blank key
keeps the saved key for the same URL; changing the URL drops it unless you
enter a key again. **Forget settings** deletes the configuration and credential.
For OpenRouter, save an API key. The address is fixed to OpenRouter over HTTPS; configure a proxy with the generic OpenAI-compatible engine.
For MuAPI, save the MuAPI key under **Settings → Integrations**; the engine needs no key of its own and its only setting is an optional default model.

In **Agents → Model and approvals**, choose a reasoning effort for that agent's
selected model when the model supports it. New conversations from the agent use
that effort by default; a conversation's engine/model dialog can override it.

## Messages while an answer is running

The composer stays available during a turn. Engines that advertise live steering
receive a text message in the running turn; currently Codex uses the app-server
`turn/steer` request. Other engines queue the text and send it as the next turn
when the current one ends. Queued messages are kept in this browser profile and
can be removed before they are sent. Attachments are not included in a mid-turn
message.


Settings forms come from each adapter's `config_fields` and `setup` descriptors.
Ready engines appear before engines that need setup, including in engine pickers.
Connection commands for other engines are displayed for the person to run.
Under the generic endpoint card, **Fill address from template** supplies
an address for Ollama, LM Studio, Groq, Cerebras, Mistral or OpenAI. It supplies
no key or model. These services have not been checked with real accounts.

### Google account models through Antigravity

In **Settings → Engines → Google Gemini (Antigravity)**, select **Install
Antigravity**, then **Sign in with Google**, then **Continue to Google sign-in**.
The installer downloads Google's official ACP runtime 1.4.3, checks the pinned
SHA-256 from the [ACP registry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json),
rejects unexpected archive members, and validates its ACP identity before
publishing the install. macOS and Linux on Intel and ARM64 are supported;
Windows support is deferred. The installer checks the actual archive size and
expanded size against available free space before unpacking.

Sign in with an eligible personal Google account. This connection does not use
Gemini API keys or Enterprise authentication. Google's [authentication guide](https://www.antigravity.google/docs/install?tab=cli)
describes the available account routes; [model availability](https://www.antigravity.google/docs/models/)
depends on the account's plan. Suparagent discovers the account's models after
sign-in. **Refresh models** reloads them; **Check again** reads the saved
catalog without starting another OAuth flow. Select Antigravity and one of
these models in the normal chat or agent picker. Unsupported model IDs fail
before a prompt is sent. The advanced default model must be in this catalog.

One Google account is connected at a time. **Switch Google account** prepares
a new isolated profile and replaces the old one only after successful sign-in
and model discovery. **Remove Google account** deletes the app's profile and
credentials; it does not revoke the grant at Google. Existing native sessions
cannot resume under a replacement account: start a new session. When the app
runs on another computer, use the sign-in card's redirect URL field to forward
the complete localhost redirect back to the server. The callback must match
the pending loopback port and OAuth state. Pending sign-in can be cancelled
and expires after five minutes of waiting for authentication.

Runtime files and UUID account profiles live under `antigravity/` next to the
configured SQLite path (also on PostgreSQL). The official runtime manages its
refresh credentials in the private profile's `antigravity-acp/acp_token.json`;
the profile reference and default model use the encrypted engine configuration.
`GEMINI_HOME` and forced file storage isolate it from the IDE and global Gemini
login. Google API keys, ADC/project configuration and provider overrides are
removed from the child environment. OAuth URLs stay in pending setup memory;
native stderr is discarded and callback codes are excluded from request logs.

Every new or resumed session must confirm `mode=default` before a prompt.
Suparagent handles the resulting permission requests, including plan-mode
denials and workspace-limited accept-edits. Native sessions resume through
`session/resume`; Stop sends `session/cancel`. Images, agent computers and
Enterprise sign-in are not enabled for this engine.

Verification on 2026-10-25: synthetic process and API tests cover installation
integrity checks, account isolation/switch/removal, callback validation,
discovery, model and approval-mode confirmation, permission handling, Stop,
and resume. The official macOS ARM64 1.4.3 archive passed SHA-256 validation,
ACP initialization, and OAuth URL startup in a temporary profile. A completed
real-account sign-in, refresh, model prompt, approval and restart/resume run
is still required before claiming end-to-end account compatibility. Other
platform assets are pinned from the registry but have not been executed here.

Choose an engine and model in the Agents panel or before sending a new chat.
The model field offers catalog suggestions and accepts a custom ID only when
the engine supports it. The generic ACP engine uses its CLI's configured model;
its picker exposes only the agent default. A computer attached to an agent
requires a computer-capable engine (Claude, or Codex for Docker computers).

An existing conversation keeps its engine. Its header lets you change the
model while idle. An explicit thread model overrides the agent; an unset one
follows the agent's model only while they share a provider, otherwise it uses
the engine default. Changing an agent's engine affects new conversations.

## The contract

`backend/app/services/provider_adapter.py`. An adapter has:

- `key`, `label`, `kind` (`cli`, `acp`, `api`).
- `capabilities`: flags the runtime reads instead of engine names; the API exposes
  the six public flags below other than the internal `memory_tools` flag.

  | Flag | Meaning |
  |---|---|
  | `tools` | can run tools (commands, file edits) in the workspace |
  | `approvals` | its tool calls go through the approval gate |
  | `mcp` | can mount an MCP server this app gives it |
  | `memory_tools` | mounts only the read-only past-conversation search ([MEMORY.md](MEMORY.md)); ACP agents set this without `mcp`; Claude and Codex also mount team tools through `mcp` |
  | `images` | accepts images attached to a message ([EVERYDAY.md](EVERYDAY.md)); an image for any other engine is refused with `images_unsupported` |
  | `resume` | a conversation continues with the engine's earlier context |
  | `computers` | its turns can run their tools in an agent computer |

- `models` (static catalog), `custom_models` (any id accepted), and `probe()`,
  which may also return a live catalog.
- `new_session_id()`, `status()`, `run_turn(ctx, sink, gate)`: the turn API the
  runtime already used. A turn reports normalized events (`assistant.message`,
  `tool.started`, `tool.completed`, typing deltas) through the sink, asks a
  person through the gate, and returns a `TurnOutcome`, which may now carry
  `provider_state` (the engine's own conversation id, never a secret).
- For an engine with a saved configuration: `needs_config`,
  `validate_config(payload, current)` and `public_config(config)` (never a
  secret).

Every one of these except the turn API is optional; the registry fills in safe
defaults (no capabilities, any model, a probe derived from `status()`).

### Complete engine capability matrix

| Feature / Capability | Claude | Codex | Gemini CLI | Antigravity | Cursor | OpenCode (opt-in) | Generic ACP | OpenAI-compatible | OpenRouter |
|---|---|---|---|---|---|---|---|---|---|
| **Adapter kind** | native CLI | native CLI | ACP preset | ACP managed | ACP preset | ACP preset | ACP generic | API chat | API preset |
| **Tools & function calling** | yes | yes | yes | yes | yes | yes | yes | yes, when the model supports function calling | yes, when the model supports function calling |
| **Approval gate** | yes (Ask, Accept edits, Auto) | yes (Ask, Accept edits, Auto) | yes (Ask, Accept edits) | yes (Ask, Accept edits) | yes (Ask, Accept edits, Auto) | yes (Ask, Accept edits) | yes (allow_once) | yes (the app's own gate) | yes (the app's own gate) |
| **App-mounted MCP** | yes (team, memory, computer) | yes (team, memory, Docker computer) | memory search only | memory search only | memory search only | memory search only | memory search only | yes (team, memory, pages, data, connected apps) | yes (team, memory, pages, data, connected apps) |
| **Vision / Images** | yes (stream-json content) | no | no | no | no | no | no | no | no |
| **Resume & session state** | yes (`--resume`) | yes (`thread/resume`) | yes (or folded history) | yes (or folded history) | yes (or folded history) | yes (or folded history) | yes (`session/load` or history) | stored history (24k cap) | stored history (24k cap) |
| **Computers & browser** | Docker, browser, Mac desktop | Docker, browser | no | no | no | no | no | no | no |
| **Connected apps (Composio)** | yes (GitHub, Gmail, Calendar) | yes (GitHub, Gmail, Calendar) | no | no | no | no | no | yes | yes |
| **Reasoning effort selection** | no | yes (metadata supported) | yes (`thought_level`/`effort`) | yes (account catalog) | no | no | no | yes (reasoning models) | yes (reasoning models) |
| **Mid-turn live steering** | no (queued) | yes (`turn/steer`) | no (queued) | no (queued) | no (queued) | no (queued) | no (queued) | no (queued) | no (queued) |
| **Specialized routines** | Gmail draft routine | no | no | no | no | no | no | no | no |
| **Supported OS** | macOS, Linux, Windows | macOS, Linux, Windows | macOS, Linux | macOS, Linux | macOS, Linux | macOS, Linux | macOS, Linux, Windows | macOS, Linux, Windows | macOS, Linux, Windows |
| **Qualification status** | Qualified (Mac & Windows) | Verified (app-server & desktop) | Verified (0.34.0 specs) | Verified (1.4.3 runtime) | Verified (ACP specs) | Experimental (default-off) | Qualified (ACP suite) | Verified (local & mock) | Verified (mock HTTP API) |

## The registry

`backend/app/services/engine_registry.py`, `GET /api/v1/engines`.

- Built from the runtime's adapters. An adapter that cannot be constructed is
  kept as an unavailable engine with the reason; the rest still load.
- Nothing is probed at startup. A probe runs when someone asks for the
  engines, is bounded (12 s overall, 5 to 8 s per CLI call) and kills the
  process group of a CLI that does not answer. A probe that raises or hangs
  reports `available: false` with a reason; the request never fails.
- Results are kept for 15 s; `?refresh=true` checks again.
- Each entry: `id`, `label`, `kind`, `installed`, `version`, `signed_in`,
  `available`, `reason`, `models` (with `default`), `default_model`,
  `custom_models`, `capabilities`, `configurable`, `config` (no secrets).
- Probes read one fact from CLI output (`codex login status` prints the
  account; only "Logged in" / "Not logged in" is read) and never log it.

## Validation

- Agents (`POST`/`PATCH /api/v1/agents`) and threads (`POST /api/v1/threads`,
  `PATCH` with `model`) must name a registered engine (`unknown_provider`) and
  a model it accepts (`unknown_model`). A model id is one token (letters,
  digits, `. _ : / @ + - [ ]`, not starting with `-`); engines with
  `custom_models: false` (the ACP agent) take only their catalog.
- An agent can change engine. Its conversations keep the engine they started
  on; an agent's model applies only to conversations on the agent's engine.
- Computers need an engine with the `computers` flag (Claude, and Codex for
  Docker computers): `POST /agents/{id}/computer` answers 409
  `engine_without_computers` for an engine without the flag, moving an agent
  with a computer to such an engine is refused the same way, and a turn that
  still meets this combination fails with that code.

## Claude web sign-in

With Claude Code installed on the server, choose **Sign in to Claude** in
Settings → Engines. Open the provider link, sign in with your own account, and
paste the code shown by the provider page into Settings. The installed,
unmodified CLI handles authentication. Suparagent passes the code once over its
private input pipe; it does not save it. Success requires `claude auth status
--json` to report a signed-in account, and an existing working account is kept.

The initiating owner session alone can read, complete or cancel its flow.
Browser writes require CSRF; chat-scoped devices cannot access this setup.
The CLI output is bounded and private; only an HTTPS authorization URL on an
explicitly allowed provider host is exposed. A five-minute expiry, cancellation
and backend shutdown stop the child. App sign-ins share a lock in the CLI's
credential folder, including a configured absolute `CLAUDE_CONFIG_DIR`.
Sign-in state is process-local: keep Settings open, and use one worker or
session affinity. Sign-out can be initiated directly in Settings → Engines
via the Sign out action (backed by `/api/v1/engines/claude/logout`), or from the
server terminal. Windows and macOS packaged-app lifecycles have been qualified.

## Codex

With the Codex CLI installed on the server, choose **Sign in to Codex** in
Settings → Engines. Open the ChatGPT device sign-in link and enter the code.
Device-code login may need enabling in your ChatGPT security settings. Existing
working CLI logins are kept. The app confirms success with `codex login status`;
it never returns the CLI output or credentials. The account stays in the CLI's
usual home (including a configured `CODEX_HOME`), available to server-side runs.

Only the admin browser/device session that starts a flow can read its code or
cancel it. Codes are not broadcast as chat events. The process has a five-minute
limit, a shorter deadline to produce its code, bounded output, and is stopped
on Cancel or backend shutdown. Competing app sign-ins for the same credential
home are refused, including across backend processes. A page reload loses the
in-memory flow handle; wait for expiry before starting again. Browser setup
requires requests to reach the backend process that started it when using
multiple workers. Settings → Engines provides an in-app Sign out action for Codex (backed by
`/api/v1/engines/codex/logout`). Windows and macOS desktop runtimes have been qualified.

One `codex app-server` per turn: `initialize`, `thread/start` or
`thread/resume` (Codex's thread id is kept in `provider_state`), `turn/start`,
then notifications until `turn/completed`. Approval modes map onto Codex's own
policy and sandbox, sent on every thread and turn call and checked against what
Codex reports back (a mismatch fails the turn before it starts):

| Mode | approvalPolicy | sandbox | What this app adds |
|---|---|---|---|
| ask | `untrusted` | `workspace-write` | every command/file-change request becomes a card |
| accept_edits | `untrusted` | `workspace-write` | a file change wholly inside the workspace is accepted without a card |
| approve_for_me | `on-request` | `workspace-write` | Codex's native auto reviewer handles eligible requests; remaining requests become cards |
| plan | `never` | `read-only` | any request that still arrives is declined |
| tools off | `never` | `read-only` | as plan |

Commands are put to the gate as `Bash` with the exact command Codex will run,
so saved "always allow" rules and the safety floor apply. MCP tool approvals
for servers in your own Codex config go through the gate; other requests
(`item/tool/call`, user-input questions, extra permissions, other
elicitations) are refused. Stop sends `turn/interrupt`, then the process group
is killed. A missing Codex thread on resume marks the session `broken`.

Cursor's **Approve for me** mode passes its native `--auto-review` flag before
`acp`. Claude's mode uses its native `--permission-mode auto` reviewer
for local CLI tools. Turns with connected apps, marketplace tools, custom MCP
servers, team tools, or computer/browser controls use Ask so those tools keep their app-level approval
gates. Claude may report that `auto` is unavailable for the selected model or
account; in that case its normal Ask behavior applies. Engines without a native
reviewer do not offer this mode and treat a stored/API-supplied value as Ask.

**Agent computers.** A Codex agent can have a Docker computer (not the native
Mac desktop, which stays Claude-only). The turn mounts the computer's MCP server
as the `computer` server for that thread only, asked about on every call (the
card, saved rules and the one-use permit are the same as Claude's, and the tool
is `mcp__computer__<tool>`). Codex's own tools are switched off so nothing can
run on this machine: the thread config sets `features.shell_tool`,
`features.unified_exec`, `features.view_image` to false and `web_search` to
disabled, every turn is sent with `environments: []` (this needs the
`experimentalApi` capability, requested only for computer turns), the sandbox is
read-only, and your own `config.toml` MCP servers are disabled for the thread.
If a command or file-change item still starts, the turn is stopped with
`codex_confinement_failed` and nothing is approved. Checked against codex-cli
0.164.0 with a real Docker computer: the command ran in the container and no
file appeared on the host. An older Codex that rejects these fields fails the
turn instead of running unconfined.

Known differences from Claude: Codex loads your own `~/.codex/config.toml`
(including its MCP servers) and its read-only sandbox lets it read files
anywhere on disk without asking; Claude's ask mode asks about reads outside
the workspace.

## ACP agent

One process per turn from the saved command (split like a shell, never run
through one): `initialize` (file system and terminal advertised as off),
`session/new` with no MCP servers (an agent with notes on gets the one read-only memory-search server, see [MEMORY.md](MEMORY.md)), or `session/load` when the agent can load
sessions, then `session/prompt`. An agent that cannot load sessions gets the
conversation so far as text. `session/request_permission` goes through the
gate; only an `allow_once` option approves (never `allow_always`), Deny picks
`reject_once`, and plan or tools-off refuse without a card. Stop sends
`session/cancel`, then kills. Model choice stays inside the agent.

## OpenAI-compatible endpoint

`base_url`, optional default `model` and optional key are saved
encrypted (one `user_credential` row, `engine:openai_compat`). The key is sent
only as `Authorization: Bearer` to that address, is kept for the same address
only, and is never returned, logged or stored in events or the decision log;
endpoint errors have it removed. Each turn sends the stored history (newest
kept, 120,000 characters) with the agent's instructions as the system message.

### Tools

When the model supports function calling, the app runs the tool loop itself
(`openai_chat_adapter.py`, `chat_tools.py`): it offers the tools, puts every
call to the same approval gate as the other engines, runs it and sends the
result back. The tools are:

- the app's MCP servers mounted for the turn (team, memory, pages, check-backs,
  Chrome, Data, connected apps, marketplace);
- `Read`, `Write`, `Edit`, `Glob`, `Grep` and `Bash` in the agent's workspace.
  These are off when **Allow tools on this computer** is off, on a server with
  host execution disabled, with the turn sandbox on, and in draft-only, ticket
  and no-tools turns. Plan only offers the three reading tools. The shell gets
  no environment variable whose name looks like a credential.

A turn stops after 64 model requests, 200 calls, or the same call failing three
times. If the server answers that it has no tool support, the turn continues as
a plain chat. A local model that writes a call as `<tool_call>` text is still
understood. Earlier turns' tool results are not sent again. There is no agent
computer or browser and no image input. Small local models often choose tools
badly.

Checked against a mock endpoint; no turn has yet been run with a real model.

## OpenRouter

A preset of the OpenAI-compatible engine (`OpenRouterAdapter` in
`backend/app/services/openai_chat_adapter.py`), registered as its own engine
`openrouter` with its own saved configuration (`engine:openrouter`), so it can
be set up beside a local endpoint. Everything above applies, with these
differences:

- The address is fixed to `https://openrouter.ai/api/v1`. Configuration requests
  containing `base_url` are rejected. Use the OpenAI-compatible engine for a
  proxy. Older saved proxy configurations must be saved there again; they are
  refused without sending the key to that proxy.
- A key is required. Readiness authenticates through `GET /key`, independently
  of the public model catalog. A rejected key reports signed out. A failed or
  malformed key check reports unavailable without displaying its body.
- Model ids use `vendor/model` with an optional variant such as `:free`.
  Refresh lists up to 600 models from `GET /models`, labels free models, and
  puts free models supporting tools first (tools work only on models that support them).
  A free-tier key with no chosen model uses the first available free model.
  Other keys require a chosen model; the app does not select a paid model.
- Requests to openrouter.ai also carry OpenRouter's optional app-attribution
  headers, `HTTP-Referer: https://github.com/Anil-matcha/suparagent` and
  `X-Title: Suparagent`. They tell OpenRouter that this account's traffic comes
  from Suparagent (OpenRouter uses them for its public app rankings), and they
  are sent only to openrouter.ai.
- Tools work as for any OpenAI-compatible endpoint; no images or
  computers. HTTP 402 is a credit limit. A `free-models-per-day` refusal is a
  usage limit; a general 429 is a rate limit. No reset time is guessed.

Tested against a mock endpoint only; no turn has been run against the real
OpenRouter service yet.

## MuAPI

A preset of the OpenAI-compatible engine (`MuapiChatAdapter` in
`backend/app/services/openai_chat_adapter.py`), registered as its own engine
`muapi`. Everything under the OpenAI-compatible engine applies, with these
differences:

- **The key comes from Settings → Integrations.** The engine has no key field.
  The key saved there for MuAPI is read each time a turn or a status check
  starts (`ThreadRuntime.engine_config`) and is never copied into the engine's
  own saved configuration (`engine:muapi` holds at most a default model). It is
  sent only to `api.muapi.ai`. Disconnecting MuAPI under Integrations makes the
  engine report "Save your MuAPI key in Settings → Integrations".
- **Two routes.** MuAPI lists chat models at `https://api.muapi.ai/openai/v1/models`
  but chats at `https://api.muapi.ai/v1/chat/completions`, which the generic
  engine (one base address for both) cannot do. The address is fixed; there is
  no proxy option.
- **Models.** The list shows MuAPI's `gpt-` models first (`gpt-5-6-sol`,
  `gpt-5-6-terra`, `gpt-5-6-luna` on 2026-11-25) and then the community models it
  also lists, labelled "(community)". With no model chosen the default is
  `gpt-5-6-sol`. Luna stays in the list but is not the default: in testing it
  sometimes (about 2 runs in 10) ended a long answer with made-up
  interactive-card code (`<radio-group>`, `{#each}`) that shows as raw text.
  Every MuAPI turn adds a line to the system prompt asking for plain Markdown
  only; it lowered the rate but did not remove it for Luna. Sol and Terra showed
  none in 7 runs each, which is a small sample.
- **Not tracked.** MuAPI's chat route returns token counts but no cost. A
  MuAPI chat shows tokens ("1.5k in · 793 out") and "cost not reported", is
  **not recorded in any spend ledger and does not count toward spending limits**,
  and is billed by MuAPI to the account that owns the key. The app has no
  per-token price for these models, so it does not estimate one.
- Tools work as for any OpenAI-compatible endpoint, on models that support
  function calling, with at most 64 tools a request. No images or
  computers.

Tested with a mock endpoint (model order, the key and host rules, a refused or
failed model list, a full turn through the runtime) and, on 2026-11-25, against
real MuAPI: the model list loaded (22 models), short and long chats returned
answers in the Windows dev app. Not checked: the amount charged, tool-style use,
macOS, Linux, the packaged installers, and a server install.

## Limits and the fallback engine

When an engine refuses a turn for a usage limit, a rate limit or a lack of
credits, the runtime recognises it for every engine
(`backend/app/services/engine_errors.py`): Claude's usage-limit words and its
refusing `rate_limit_event` (with the reset time it reports), Codex's rate and
usage limits, and an OpenAI-compatible endpoint's 429 or
`insufficient_quota`. Only failures the engine itself reported are read, never
a timeout or a crash. The turn fails with `error_code` `engine_limited` and a
plain message that says when the limit resets when the engine said so.
Claude's API-error frames are no longer stored as if they were the answer.

The engine is then marked limited in this backend's memory: `GET
/api/v1/engines` returns `limit` (`kind` usage_limit, rate_limit or credits,
`resets_at`, `since`, `message`) until the reset time, a minute for a rate
limit that named none, or until a turn on that engine succeeds. The engine
picker shows a chip ("Usage limit · resets in 2h 5m") and the message.

An agent may name a **fallback engine** and model (`fallback_provider`,
`fallback_model` on `POST/PATCH /api/v1/agents`, or **Fallback engine when
limited** in the Agents panel; it must be another engine than the agent's own,
422 `invalid_fallback` otherwise). A turn moves to it only when all of these
hold:

- the engine refused the turn **before accepting it**: no output, no tool
  call, no approval question and no typing had come from it. A limit hit after
  the engine started is never moved (it may have run tools); the message says
  so;
- the fallback covers what the turn needs: tools and approvals when the turn
  has tools (an engine with tools but no approval gate would run them
  unasked), images when the message has any, an agent computer when the agent
  has one, and, for a conversation that already has messages, the earlier
  messages: only an engine that replays the stored transcript (OpenAI-compatible)
  can take a continuing conversation, since no engine can resume another
  engine's session;
- the fallback is ready, accepts the model, and is not limited itself.

Then the transcript gets an `engine.switched` event (from, to, model, reason,
reset time, and the message "Switched this turn to X because Y refused it
before starting: ...") shown as its own notice, and the same turn runs on the
fallback. The conversation stays on its own engine: the fallback's session and
state are not kept, so the next message tries the conversation's engine again.
For an engine with a native session, that next message includes the missing
fallback exchanges as explicitly framed historical records, including partial
output and tool records from failed fallback turns. This handoff is derived
from the stored transcript and survives a backend restart. It grants no new
permission and does not rerun a turn. A successful turn on the original engine
consumes the handoff; an explicit session reset discards it. Records over
24,000 characters use a bounded excerpt summary; the full transcript stays
stored. A replaying fallback uses its own context budget and token estimate.
When a switching condition fails, the turn fails with `engine_limited`, the reason the fallback could
not take it, and the next step. There is never a silent switch, and a limit is
never retried on the same engine.

Limits are per backend process (a restart forgets them until the next refusal).

## Future engine enhancements

- Multi-instance engine registrations (e.g. configuring multiple distinct ACP agents or endpoints concurrently).
- Several instances of one engine (two ACP agents, two endpoints), per-engine
  icons, installing or signing in to an engine from the app.
- Moving a continuing conversation to a session engine (Claude, Codex) when its
  own engine is limited; a fallback chain of more than one engine; usage-limit
  meters read ahead of a refusal.
- Model prices, context windows and usage-limit meters.
- Images (attached text files work everywhere), team-tool MCP servers for engines other than Claude and Codex, and computers for engines other than Claude and Codex (Codex mounts team tools, the computer's tools and the read-only memory search; ACP agents get only the memory search).
- A long-lived engine process across turns (each turn starts one).


## ACP preset engines

Gemini CLI (`gemini`) and Cursor (`cursor`) use the same ACP transport, approval gate, workspace, transcript replay, resume and Stop handling as the custom ACP engine. Install and sign-in advice appears in Settings → Engines. Program overrides contain the program only (for example `npx -y @google/gemini-cli`); the preset adds the ACP arguments itself. Optional saved keys are encrypted, write-only, and injected only into that engine's process. The engine's own shell commands can read those keys.

- **Gemini CLI:** install `npm install -g @google/gemini-cli`, run `gemini` to sign in or save an API key. Starts with `--acp --approval-mode default`, plus `-m` for a selected model. Existing refreshable Google login files and API keys are detected locally. Vertex configuration must be opted in through `SUPARAGENT_ENGINE_ENV`; consumer login availability depends on Google's current policy. Static model suggestions accept custom IDs.
- **Cursor:** install from [Cursor's CLI documentation](https://cursor.com/docs/cli), then `cursor-agent login` or save a key. Starts with `cursor-agent acp`, without automatic approval flags. Credentials suppress ACP browser authentication. Status and model discovery use bounded CLI commands. A selected model must be offered by the session and accepted by `session/set_model`; refusal ends the turn before the prompt. Cursor's `cursor/ask_question` extension is answered as unsupported, so it cannot hang waiting for a question card.
- **OpenCode (experimental):** install `npm install -g opencode-ai` and run `opencode auth login`. Discovery uses `opencode models` without creating a session. A model must be offered by the session's configuration and confirmed by `session/set_config_option`. Additional saved provider-key maps are not implemented. OpenCode strips ambient foreign API keys and configuration overrides, pins project configuration off, and supplies `OPENCODE_PERMISSION` asking for every tool (edit/bash denied in plan mode, all tools denied when tools are off). This override has **not** been proven against hostile real CLI configuration; OpenCode is disabled by default.
- **GitHub Copilot (experimental, opt-in):** install `npm install -g @github/copilot` and run `copilot login`, or save a token (`COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, in the CLI's own order). Starts with `copilot --acp --stdio`. The default model is Auto and sends nothing; any other model must be offered by the session's `model` option and confirmed by `session/set_config_option`, or the turn ends before the prompt. Copilot's own allow-all option stays off, so every request reaches the approval gate. Only an error that names `copilot login` counts as signed out. Usage is billed to the Copilot plan. Checked against a synthetic agent, not a real Copilot CLI or account.
- **Mistral Vibe (experimental, opt-in):** install with Mistral's script (`curl -LsSf https://mistral.ai/vibe/install.sh | bash`), then run `vibe` once in a terminal to sign in, or save a Mistral API key. Starts `vibe-acp` with no arguments. The approval level is set through the session's `mode` option (ask uses `default`, plan uses `plan`, accept-edits uses an accept-edits mode) and must be confirmed before the prompt; a session that does not offer a matching mode, or does not confirm it, ends the turn without sending the prompt. The model and the thinking level use the session's `model` and `thinking` options. This app never starts Vibe's browser sign-in from the server: a missing key or login ends the turn as signed out. A sign-in kept only in the macOS keychain cannot be read, so the status then shows unknown. Checked against a synthetic agent, not a real Vibe CLI or account.
- **Devin (experimental, opt-in):** run `devin auth login` once, or save a key (sent as `WINDSURF_API_KEY`). Starts `devin acp`. A saved key goes to the agent's authenticate request and the process environment, never to the command line. The approval level is set through the session's `mode` option and must be confirmed before the prompt: ask and accept-edits use `accept-edits`, plan uses `plan`. Accept-edits is the strictest Devin mode that can still edit, so Devin may change files without sending an approval request; shell commands still reach the approval card. A session that offers no matching mode ends the turn without sending the prompt. The default model leaves the session on whatever Devin is set to; another model must be offered and confirmed. A sign-in file from `devin auth login` is detected in the XDG data or config folder (`%APPDATA%` on Windows); if none is found the status shows unknown, not signed out. Checked against a synthetic agent, not a real Devin CLI or account.
- **Kimi Code (experimental, opt-in):** install Kimi Code from [its site](https://code.kimi.com) and run `kimi login` in a terminal. Starts `kimi acp`; the model is never passed on the command line because Kimi ignores it for ACP sessions, so it is chosen through the session's `model` option and must be offered and confirmed. The approval mode is always set explicitly through `session/set_mode` because Kimi reports `default` even when its own configuration runs it in yolo: ask and accept-edits use `default`, plan uses `plan`, and `auto` and `yolo` (which run commands without asking) are never selected. A session that offers no matching mode ends the turn without sending the prompt. There is no saved-key field. Signed in means a credential file with a token in Kimi's data folder (`KIMI_CODE_HOME`, else `~/.kimi-code/credentials`); a revoked sign-in kept as empty tokens counts as signed out. Checked against a synthetic agent, not a real Kimi CLI or account.

In the desktop app, turn on **Settings → Engines → Experimental engines → Show experimental engines** to add GitHub Copilot, Mistral Vibe, Devin and Kimi Code; it applies at once and keeps each engine's saved settings when turned off (an engine with a turn running stays until that turn ends). The desktop app ignores environment variables, so this is its only switch. On servers, `SUPARAGENT_PRESET_ENGINES` decides and wins when set; the setting is not used there.

`SUPARAGENT_PRESET_ENGINES` selects enabled presets by comma-separated ID. Unset enables `gemini,cursor,openrouter,muapi,antigravity`. An empty value disables all presets; add `opencode`, `copilot`, `vibe`, `devin` or `kimi` to also enable those experimental engines. Include `antigravity` when setting an explicit list to show Google account setup. Custom ACP and OpenAI-compatible engines are always registered. Preset CLIs are not supported on Windows yet.

For ask and accept-edits modes, Gemini always uses `--approval-mode default`, Cursor receives no automatic approval flag, and OpenCode receives ask rules. Every permission request uses the existing approval gate; accept-edits only auto-allows edits whose listed locations all lie inside the workspace. Plan mode and tools-off refuse permission requests. A vendor's own configuration can allow tools without sending a request, especially Cursor allow rules; these presets do not provide a filesystem sandbox. Review CLI configuration before enabling tools.

`engine_signed_out` means connect the engine in Settings or run the sign-in command shown there. This is a credential failure, not a usage limit, and does not trigger limit fallback. `engine_model_unavailable` means the selected model could not be confirmed; no prompt was sent. Session resume is used only when advertised; otherwise stored history is included in the new prompt.

### Preset verification record (2026-10-23)

| Engine | Checked | Not checked |
|---|---|---|
| Gemini CLI | Synthetic ACP authentication, argv, model reporting and local credential fixtures; installed 0.34.0 distribution source inspected for auth methods and flags | Real signed-in turn, real permission requests, quota messages and resume |
| Cursor | Synthetic status/models discovery, credential isolation, model selection/refusal, generic ACP lifecycle regression tests | Real CLI/account, exact live model IDs, question behavior, permission bypass from user configuration |
| OpenCode | Synthetic model discovery without sessions, model confirmation, pinned environment controls | Real CLI/account, permission overrides against hostile configuration, real resume; remains opt-in |
| OpenRouter | Mock HTTP authentication, catalog, streaming and fallback tests | Real account and credits/limit behavior |
| MuAPI (2026-11-25) | Mock HTTP model list, key and host rules, a runtime turn; real model list and chats in the Windows dev app | Charged amount (not tracked), installed app, macOS, Linux, server install |

No real-account compatibility, Windows compatibility, optional Docker package build or approval bypass resistance is claimed by these checks. Real CLI runs must record version, redacted responses and permission behavior before changing this table or default-enabling OpenCode.
