from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, PydanticBaseSettingsSource, SettingsConfigDict
from sqlalchemy import URL

from app.core import public_url
from app.desktop import profile


class Settings(BaseSettings):
    BOAT_BASE_URL : str = "https://boat.dev/api/v1"
    # Muapi Sandbox API (cloud computers billed from the user's Muapi credits).
    MUAPI_SANDBOX_BASE_URL : str = "https://api.muapi.ai/api/v1"
    # Boat is optional. Empty means no Boat sandboxes: the app starts without
    # it and anything that needs a sandbox answers "Boat is not configured".
    BOAT_API_KEY : str = ""
    # Boat bills sandbox creation to the caller's personal account unless a
    # team/org is explicitly attached to the request.
    BOAT_ORG_ID : str = ""
    # Optional trusted PEM CA bundle, also supported through backend/.env.
    SSL_CERT_FILE: str = ""

    # Opt-in web search and page fetching for Claude tasks, via HTTP MCP.
    PARALLEL_SEARCH_ENABLED: bool = False

    # Which database to use: "sqlite" or "postgres". Empty means PostgreSQL, as
    # it always has, so no existing setup changes database unless this is set.
    # (Deliberately not inferred from the POSTGRES_* values: they all have
    # defaults that match docker-compose, so a setup with none of them in .env
    # is still a PostgreSQL setup.)
    DATABASE_BACKEND: str = ""
    # SQLite database file. Empty means ~/.suparagent/suparagent.db.
    SQLITE_PATH: str = ""
    # Folder for the decision log (what was asked, and how it was settled).
    # Empty means ~/.suparagent/decisions. The desktop app uses its data folder.
    DECISION_LOG_DIR: str = ""
    # Folder for files attached to messages. Empty means ~/.suparagent/attachments.
    # The desktop app uses its data folder.
    ATTACHMENTS_DIR: str = ""
    # Optional audio transcription, loaded from backend/.env like other providers.
    AUDIO_TRANSCRIPTION_API_KEY: str = Field(default="", repr=False)
    AUDIO_TRANSCRIPTION_MODEL: str = "gpt-transcribe"
    # Folder where the backend records the engine processes it starts, so the
    # next start can end any a hard kill left running (docs/RELIABILITY.md).
    # Empty means an `engine-processes` folder next to the SQLite file (by
    # default ~/.suparagent/engine-processes, also on PostgreSQL).
    ENGINE_PROCESS_DIR: str = ""
    # Decision log months older than this many days are deleted (1 to 3650).
    DECISION_LOG_RETENTION_DAYS: int = 180

    POSTGRES_USER: str = "vadoo"
    POSTGRES_PASSWORD: str = "vadoo"
    POSTGRES_DB: str = "vadoo"
    POSTGRES_HOST: str = "localhost"
    POSTGRES_PORT: int = 5432

    TOKEN_ENCRYPTION_KEYS: str

    TELEGRAM_BOT_TOKEN: str = ""
    # Shown to web UI users as a clickable t.me/<username> link when linking
    # their Telegram account. Purely cosmetic — the link flow works without it.
    TELEGRAM_BOT_USERNAME: str = ""

    # Origin(s) allowed to call this API from a browser (the frontend's dev
    # server / deployed URL). Comma-separated.
    FRONTEND_ORIGINS: str = "http://localhost:3000"
    
    # A secret token that the webhook will require to be present in the request header. This is to prevent unauthorized requests from the public internet.
    # Only used by Boat sandboxes; empty disables the permission hook endpoint.
    HOOK_TOKEN: str = ""

    # Public URL the sandbox can reach to call back into this backend for
    # permission checks (an ngrok tunnel in dev, the real deployed URL in
    # production). No trailing slash. Only needed with Boat.
    PERMISSION_HOOK_BASE_URL: str = ""

    # Run Claude through the user's own locally installed, signed-in CLI
    # instead of a Boat sandbox. Off by default so existing deployments are
    # unaffected; see app/services/local_access_policy.py for who may use it.
    LOCAL_EXECUTION_ENABLED: bool = False
    # Host header values accepted for local execution requests (comma-separated).
    LOCAL_ALLOWED_HOSTS: str = "localhost,127.0.0.1,[::1]"
    # Full path to the real `claude` executable. Leave empty to auto-detect.
    LOCAL_CLAUDE_CLI_PATH: str = ""
    # Full path to the `codex` executable for the Codex engine. Empty means
    # auto-detect on PATH.
    LOCAL_CODEX_CLI_PATH: str = ""
    # Working directory for local runs. Empty means ~/.suparagent/local.
    LOCAL_WORKSPACE_ROOT: str = ""
    # Opt-in: give each new non-project thread its own task-workspaces folder.
    LOCAL_TASK_WORKSPACE_ISOLATION: bool = False
    # Linux server-only filesystem/PID isolation. A failed request never falls back.
    TURN_SANDBOX_ENABLED: bool = False
    # Opt-in stage D: private network namespace and public HTTP(S)-only gate.
    # Requires TURN_SANDBOX_ENABLED; never falls back to host networking.
    TURN_SANDBOX_NETWORK_ENABLED: bool = False
    # Comma-separated explicit runtime and login grants; never a whole HOME/data folder.
    TURN_SANDBOX_READONLY_PATHS: str = ""
    TURN_SANDBOX_WRITABLE_PATHS: str = ""
    TEAM_ENABLED: bool = True
    TEAM_LEAD_AUTO: bool = True
    # An agent may change its own name, title, description and instructions at the person's request without a permission prompt (Undo stays). Off by default.
    TEAM_PROFILE_AUTO: bool = False
    # Teammates may flag a gate only the person can lift (app/team/notices.py). Off by default.
    TEAM_ESCALATIONS: bool = False
    TEAM_MAX_CREATED_PER_TURN: int = 4
    TEAM_MAX_AGENTS: int = 50
    TEAM_MAX_DEPTH: int = 3
    TEAM_MAX_CHILDREN_PER_TURN: int = 8
    TEAM_MAX_JOBS_PER_ROOT: int = 24
    TEAM_MAX_EXECUTIONS_PER_ROOT: int = 48
    TEAM_MAX_PARALLEL: int = 3
    TEAM_JOB_WAIT_SECONDS: int = 300
    TEAM_JOB_QUEUE_SECONDS: int = 600
    TEAM_DELEGATE_QUEUE_SECONDS: int = 86400
    TEAM_QUESTION_WAIT_SECONDS: int = 1800
    ROOM_CHAIN_DEPTH: int = 2
    # Optional hard cap for a local agent turn. 0 leaves completion to the
    # engine and the separate inactivity watchdog.
    LOCAL_TASK_TIMEOUT_SECONDS: int = 0
    LOCAL_MAX_OUTPUT_BYTES: int = 1_000_000
    # Stored as a desktop preference; headless installs do not run the wizard.
    DESKTOP_ONBOARDING_COMPLETED: bool = False
    # Show the engines that are new and not yet checked against every setup (GitHub Copilot, Mistral Vibe,
    # Devin, Kimi Code). A desktop preference; servers list them in SUPARAGENT_PRESET_ENGINES instead.
    EXPERIMENTAL_ENGINES: bool = False
    # Let local Claude use tools (read/write files, run commands) in its
    # workspace. Every tool call the CLI would ask about waits for a human
    # Allow/Deny in the web UI. Off by default: runs stay chat-only.
    LOCAL_TOOLS_ENABLED: bool = False
    # An approval nobody answers within this time is denied.
    LOCAL_APPROVAL_TIMEOUT_SECONDS: int = 300
    # Spending limits for paid marketplace tools, in US cents (docs/TEMPLATES.md). A tool is paid when its input
    # takes max_cost_usd. 0 refuses every paid call. Only the owner changes these, never an agent.
    SPEND_PER_CALL_CENTS: int = 50
    SPEND_PER_RUN_CENTS: int = 200
    SPEND_PER_WORKER_MONTH_CENTS: int = 2000

    # Owner authentication (docs/AUTH.md). Host names this server answers to,
    # comma-separated; a request with any other Host header is refused (DNS
    # rebinding). Add your public name when self-hosting, e.g.
    # "localhost,127.0.0.1,[::1],dots.example.com". A "*.example.com" entry
    # matches its subdomains.
    TRUSTED_HOSTS: str = "localhost,127.0.0.1,[::1]"
    # The address people use to reach a self-hosted server, e.g.
    # "https://dots.example.com" (scheme and host only, no path). Its host name
    # is answered to as if it were listed in TRUSTED_HOSTS, and pairing links
    # printed on the server use it. Empty for the desktop app and local use.
    SUPARAGENT_PUBLIC_URL: str = ""
    # Where a browser returns after signing in to a custom MCP server (OAuth) when that is not the
    # server's own address, for example a hosted workspace whose sandbox is only reachable through the
    # control plane: "https://suparagent.ai". Scheme and host only. Empty: SUPARAGENT_PUBLIC_URL, then the
    # address the request came to. Not used by the desktop app, which returns to a loopback listener.
    SUPARAGENT_OAUTH_CALLBACK_ORIGIN: str = ""
    # Where senders reach this server's routine webhooks when that is not the server's own
    # address, e.g. "https://dots.example.com/hooks/a/<key>" behind a gateway that forwards to
    # "/hooks/<id>". The full address shown for a routine is "<base>/<id>". Empty: "/hooks/<id>".
    SUPARAGENT_WEBHOOK_BASE: str = ""
    # Hosted deployments only: give each signed-in account its own PostgreSQL schema
    # (app/db/tenant_schema.py). Off for the desktop app and self-hosting.
    TENANT_SCHEMAS_ENABLED: bool = False
    # Hosted deployments: the server never starts engine, tool or helper processes on its own
    # machine (app/core/host_exec.py). Signed-in accounts are then allowed through the
    # local-execution policy, because nothing they do can run here.
    HOST_EXECUTION_DISABLED: bool = False
    # A hosted account's own sandbox: the app runs engines here, but the sandbox is small, so agents
    # get no Docker computer inside it (the Computer panel says so).
    HOSTED_SANDBOX: bool = False
    # Hosted only: run the Data workspace inside the account's own Boat sandbox (services/data_remote.py). On by default.
    # Set it false and a hosted server refuses the Data routes, because DuckDB files must never sit on the shared
    # control plane's disk.
    HOSTED_DATA_VIA_BOAT: bool = True
    # Dedicated always-on single-owner cloud server (the cloud-home container).
    SUPARAGENT_CLOUD_HOME: bool = False
    # Optional SSH config alias (~/.ssh/config) for Bring Your Own VPS Docker computers.
    SUPARAGENT_VPS_SSH_ALIAS: str = ""
    # Hosted workspace grants (auth/grant.py). When both are set, every request must carry a grant signed by the
    # hosted control plane for exactly this workspace, and cookie sessions are refused. Unset: nothing changes.
    # HOSTED_GRANT_PUBLIC_KEYS is JSON {"<key id>": "<base64url Ed25519 public key>"} or "<key id>=<key>,...".
    HOSTED_WORKSPACE_ID: str = ""
    HOSTED_GRANT_PUBLIC_KEYS: str = ""
    # A headless Chromium on this machine for agents with no Docker computer (computers/local_browser.py):
    # its tools reach the engine as one extra MCP server, and every page goes through a local egress gate.
    # Off until the resource guard exists; never on where HOST_EXECUTION_DISABLED is set.
    LOCAL_BROWSER_ENABLED: bool = False
    # Motion graphics rendering on this machine for agents with no Docker computer (computers/host_motion.py):
    # an approved one-time install of the pinned renderer, then approved renders with the owner's Chrome.
    # Off by default; never on where HOST_EXECUTION_DISABLED is set.
    HOST_MOTION_ENABLED: bool = False
    # Hosted deployments: the folder holding one subfolder per account for its files (workspace,
    # memory, attachments, decision log). Empty means ~/.suparagent/tenants.
    TENANT_DATA_DIR: str = ""
    # Owner sign-in: how long a signed-in browser or device stays signed in without use, in days
    # (1 to 90; each use renews it, up to the 180-day cap), and where failed-attempt lockouts are
    # kept so a restart does not forget them. Empty state folder means next to the database
    # (SQLite or desktop profile); with PostgreSQL and no path, lockouts stay in memory.
    AUTH_SESSION_DAYS: int = 30
    # One limit for every agent tool call made through the app (connected apps,
    # marketplace tools). A call still running after this is stopped.
    TOOL_CALL_TIMEOUT_SECONDS: int = 120
    # A connected-app result longer than this many characters is saved and the agent gets a preview.
    LARGE_TOOL_RESULT_CHARS: int = 20000
    # Image generation (BL-114): any OpenAI-compatible images endpoint. Off until a key is set.
    IMAGE_API_BASE_URL: str = "https://api.openai.com/v1"
    IMAGE_API_KEY: str = ""
    IMAGE_MODEL: str = "gpt-image-2.6-flare"
    # Spoken replies (BL-53): the voice a reply is read in. An id from app/services/speech_voices.py.
    SPEECH_VOICE: str = "eleven-daniel"
    AUTH_LIMITS_DIR: str = ""
    # Whether a request from this machine needs no sign-in:
    #   off       every request signs in (default; safest)
    #   programs  loopback programs (curl, scripts) act as the owner; browsers
    #             still sign in. Agents running on this machine can then call
    #             the API as the owner too.
    #   all       loopback programs and browsers act as the owner (development)
    # Loopback trust never applies to a request with proxy headers.
    LOOPBACK_TRUST: str = "off"

    # Durable threads: a running turn refreshes its heartbeat this often, and a
    # turn whose heartbeat is older than the lease is marked interrupted (never
    # resumed or replayed). The lease must be several heartbeats long.
    THREAD_HEARTBEAT_SECONDS: int = 10
    THREAD_LEASE_SECONDS: int = 60
    # The turn watchdog: a turn whose engine does nothing (no event, no typing)
    # for this long, while not waiting on an approval, is stopped and fails with
    # `engine_stalled`. This inactivity limit is separate from the active-time
    # answer limit. 0 turns it off.
    TURN_STALL_SECONDS: float = 600

    # Memory upkeep (docs/MEMORY.md): a conversation with an agent that has been
    # quiet for this many seconds (or has had 6 turns) is read once by a quick
    # model call that files the facts worth keeping. 0 switches the call off for
    # every agent.
    MEMORY_CAPTURE_QUIET_SECONDS: float = 120
    # Optional smaller model for those calls, per engine: "claude=haiku,openai_compat=llama3".
    # An engine not listed uses "haiku" on Claude, and the endpoint's own model elsewhere.
    # The call always goes to the engine the conversation already uses.
    MEMORY_HELPER_MODEL: str = ""
    # Compaction of a replayed conversation (docs/MEMORY.md): on by default, the
    # engine the conversation already uses writes the summary of the folded part when
    # it has a quick call (the folded text is redacted first, 20 seconds at most, a
    # failure keeps the excerpt summary). False switches it off for every agent.
    COMPACTION_MODEL_SUMMARY: bool = True
    # The helper model (docs/MEMORY.md): one connected engine (and, optionally, one
    # of its models) that writes the background texts an agent's own engine cannot
    # (Codex and ACP agents). Unset means no helper, so nothing new leaves the
    # agent's own provider. The environment wins over the Memory settings; an empty
    # HELPER_ENGINE switches a saved helper off.
    HELPER_ENGINE: str | None = None
    HELPER_MODEL: str | None = None
    # The nightly tidy-up runs once a day after this local hour (0-23) for each
    # agent with notes and upkeep on, never while it is working. 24 switches it off.
    MEMORY_TIDY_HOUR: int = 3

    # Keep the prompt cache warm (docs/ENGINES.md): off by default. When on (here or
    # in Settings), recently used Claude and Codex chats get one tiny message every
    # few minutes so a long conversation stays cached. At most this many chats, each
    # left alone after this many hours without the person, never while a turn runs.
    CACHE_KEEP_WARM: bool = False
    CACHE_KEEP_WARM_MAX_THREADS: int = Field(default=3, ge=1, le=10)
    CACHE_KEEP_WARM_IDLE_HOURS: float = Field(default=2.0, ge=0.25, le=12.0)
    # The gap between two messages to one chat; always kept under the cache lifetime.
    CACHE_KEEP_WARM_INTERVAL_SECONDS: int = Field(default=240, ge=30, le=270)

    # Routines (docs/ROUTINES.md): how often the scheduler looks for due and
    # finished runs, the largest webhook body accepted, and an optional
    # Telegram chat that also gets routine notifications (needs
    # TELEGRAM_BOT_TOKEN; empty means in-app notifications only).
    ROUTINE_POLL_SECONDS: float = 5.0
    ROUTINE_WEBHOOK_MAX_BYTES: int = 65_536
    ROUTINE_TELEGRAM_CHAT_ID: str = ""

    # Chrome extension (BL-184): comma-separated 32-char extension IDs allowed
    # to connect from chrome-extension://<id>. Empty denies every extension id.
    CHROME_EXTENSION_IDS: str = ""
    # Outward MCP gateway (BL-192): per-token calls per minute and daily turns.
    MCP_SERVER_RATE_LIMIT_PER_MINUTE: int = Field(default=60, ge=1, le=600)
    MCP_SERVER_DAILY_TURN_CAP: int = Field(default=200, ge=1, le=10000)

    model_config = SettingsConfigDict(env_file='.env', env_file_encoding='utf-8')

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls: type[BaseSettings],
        init_settings: PydanticBaseSettingsSource,
        env_settings: PydanticBaseSettingsSource,
        dotenv_settings: PydanticBaseSettingsSource,
        file_secret_settings: PydanticBaseSettingsSource,
    ) -> tuple[PydanticBaseSettingsSource, ...]:
        # The desktop profile (app/desktop/profile.py) is the whole configuration of
        # a desktop launch: neither the environment nor a .env file may change it.
        # Everywhere else this is pydantic-settings' own order, unchanged.
        if profile.active():
            return (init_settings,)
        return (init_settings, env_settings, dotenv_settings, file_secret_settings)

    @property
    def FRONTEND_ORIGIN_LIST(self) -> list[str]:
        return [origin.strip() for origin in self.FRONTEND_ORIGINS.split(",") if origin.strip()]

    @property
    def CHROME_EXTENSION_ID_LIST(self) -> list[str]:
        return [item.strip().lower() for item in self.CHROME_EXTENSION_IDS.split(",") if item.strip()]

    @property
    def BOAT_ENABLED(self) -> bool:
        return bool(self.BOAT_API_KEY.strip())

    @property
    def LOCAL_ALLOWED_HOST_LIST(self) -> list[str]:
        return [host.strip().lower() for host in self.LOCAL_ALLOWED_HOSTS.split(",") if host.strip()]

    @property
    def TRUSTED_HOST_LIST(self) -> list[str]:
        hosts = [host.strip().lower() for host in self.TRUSTED_HOSTS.split(",") if host.strip()]
        public = public_url.hostname(self.SUPARAGENT_PUBLIC_URL)
        return hosts + [public] if public and public not in hosts else hosts

    @property
    def PUBLIC_ORIGIN(self) -> str:
        """The normalized public address, or "" when none is set."""
        return self.SUPARAGENT_PUBLIC_URL

    @field_validator("SUPARAGENT_PUBLIC_URL", "SUPARAGENT_OAUTH_CALLBACK_ORIGIN")
    @classmethod
    def _check_public_url(cls, value: str) -> str:
        return public_url.normalize(value)

    @field_validator("AUTH_SESSION_DAYS")
    @classmethod
    def _session_days_bounds(cls, value: int) -> int:
        if not 1 <= value <= 90:
            raise ValueError("AUTH_SESSION_DAYS must be between 1 and 90")
        return value

    @field_validator("TOOL_CALL_TIMEOUT_SECONDS")
    @classmethod
    def _tool_timeout_bounds(cls, value: int) -> int:
        if not 5 <= value <= 1800:
            raise ValueError("TOOL_CALL_TIMEOUT_SECONDS must be between 5 and 1800")
        return value

    @field_validator("LARGE_TOOL_RESULT_CHARS")
    @classmethod
    def _large_result_bounds(cls, value: int) -> int:
        if not 2000 <= value <= 200000:
            raise ValueError("LARGE_TOOL_RESULT_CHARS must be between 2000 and 200000")
        return value

    @field_validator("LOOPBACK_TRUST")
    @classmethod
    def _check_loopback_trust(cls, value: str) -> str:
        value = value.strip().lower() or "off"
        if value not in ("off", "programs", "all"):
            raise ValueError('LOOPBACK_TRUST must be "off", "programs" or "all"')
        return value

    @field_validator("DATABASE_BACKEND")
    @classmethod
    def _check_database_backend(cls, value: str) -> str:
        value = value.strip().lower()
        if value == "postgresql":
            value = "postgres"
        if value not in ("", "sqlite", "postgres"):
            raise ValueError('DATABASE_BACKEND must be "sqlite", "postgres" or empty')
        return value

    @property
    def DATABASE_KIND(self) -> str:
        """"sqlite" only when DATABASE_BACKEND says so; PostgreSQL otherwise."""
        return "sqlite" if self.DATABASE_BACKEND == "sqlite" else "postgres"

    @property
    def DATABASE_DESCRIPTION(self) -> str:
        """Which database is in use, for logs and messages (never the password)."""
        if self.DATABASE_KIND == "sqlite":
            return f"SQLite file {self.SQLITE_FILE}"
        return (
            f"PostgreSQL {self.POSTGRES_USER}@{self.POSTGRES_HOST}:{self.POSTGRES_PORT}"
            f"/{self.POSTGRES_DB}"
        )

    @property
    def SQLITE_FILE(self) -> Path:
        if self.SQLITE_PATH.strip():
            return Path(self.SQLITE_PATH).expanduser()
        return Path.home() / ".suparagent" / "suparagent.db"

    @property
    def ASYNC_DATABASE_URL(self) -> str:
        if self.DATABASE_KIND == "sqlite":
            return self._sqlite_url("sqlite+aiosqlite")
        return self._database_url("postgresql+asyncpg")

    @property
    def SYNC_DATABASE_URL(self) -> str:
        if self.DATABASE_KIND == "sqlite":
            return self._sqlite_url("sqlite")
        return self._database_url("postgresql+psycopg2")

    @property
    def POSTGRES_SYNC_URL(self) -> str:
        """The PostgreSQL URL from the POSTGRES_* values, whatever database is
        selected (the SQLite copy tool reads from it)."""
        return self._database_url("postgresql+psycopg2")

    def _sqlite_url(self, driver: str) -> str:
        # as_posix: forward slashes work for SQLite on every OS.
        return URL.create(driver, database=self.SQLITE_FILE.as_posix()).render_as_string(
            hide_password=False
        )

    def _database_url(self, driver: str) -> str:
        return URL.create(
            driver,
            username=self.POSTGRES_USER,
            password=self.POSTGRES_PASSWORD,
            host=self.POSTGRES_HOST,
            port=self.POSTGRES_PORT,
            database=self.POSTGRES_DB,
        ).render_as_string(hide_password=False)


settings = Settings(**profile.settings_overrides())  # type: ignore
