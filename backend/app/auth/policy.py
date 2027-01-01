"""Which requests need no sign-in, and what a chat-only device may do.

Both lists are allowlists: a route added later is admin-only and signed-in
until someone deliberately lists it here.
"""

import re
from dataclasses import dataclass, field

API = "/api/v1"

_ID = r"[0-9]+"

# Reachable without a session. Host and Origin checks still apply.
PUBLIC_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = tuple(
    (frozenset(methods), re.compile(f"^{API}{path}$"))
    for methods, path in (
        ({"GET", "HEAD"}, "/health"),
        ({"GET", "HEAD"}, "/version"),
        ({"GET", "HEAD"}, "/environment"),
        ({"GET", "HEAD"}, "/sandboxes/health"),
        ({"GET", "HEAD"}, "/permissions/health"),
        # Boat sandboxes call this with their own bearer (HOOK_TOKEN), checked by the route.
        ({"POST"}, r"/permissions/check/[^/]+/[0-9]+"),
        ({"GET"}, "/auth/status"),
        ({"POST"}, "/auth/setup"),
        ({"POST"}, "/auth/login"),
        ({"POST"}, "/auth/logout"),
        ({"POST"}, "/auth/pair"),
        # Joining by invitation and signing in as a member (auth/people_routes.py).
        ({"POST"}, "/auth/invites/accept"),
        ({"POST"}, "/auth/people/login"),
        # Outward MCP OAuth discovery, registration, and token exchange (routers/mcp_oauth.py).
        ({"POST", "OPTIONS"}, "/mcp/oauth/register"),
        ({"POST", "OPTIONS"}, "/mcp/oauth/token"),
    )
) + (
    (frozenset({"GET", "HEAD"}), re.compile(r"^/\.well-known/suparagent/environment$")),
    (frozenset({"GET", "HEAD", "OPTIONS"}), re.compile(r"^/\.well-known/oauth-protected-resource(?:/api/v1/mcp)?$")),
    (frozenset({"GET", "HEAD", "OPTIONS"}), re.compile(r"^/\.well-known/oauth-authorization-server$")),
    # Routine webhooks: each delivery carries the routine's own secret, checked by the route.
    (frozenset({"POST"}), re.compile(r"^/hooks/[^/]+$")),
    # Room posts: each delivery carries the room's own secret, checked by the route.
    (frozenset({"POST"}), re.compile(r"^/hooks/room/[0-9]+$")),
    # Hosted deployments: the account is named in the address (routers/hooks.py).
    (frozenset({"POST"}), re.compile(r"^/hooks/t/[0-9a-f]{32}/[0-9]+$")),
    # The same deliveries addressed for GitHub (same handler, same signature check).
    (frozenset({"POST"}), re.compile(r"^/hooks/[0-9]+/github$")),
    (frozenset({"POST"}), re.compile(r"^/hooks/t/[0-9a-f]{32}/[0-9]+/github$")),
    # Composio's trigger events: each delivery carries Composio's signature, checked by the route (routers/composio_hooks.py).
    (frozenset({"POST"}), re.compile(r"^/hooks/composio/[0-9a-f]{32}$")),
    (frozenset({"POST"}), re.compile(r"^/hooks/composio/t/[0-9a-f]{32}/[0-9a-f]{32}$")),
    (frozenset({"POST"}), re.compile(r"^/hooks/t/[0-9a-f]{32}/composio/[0-9a-f]{32}$")),
)

# What the `chat` scope reaches: conversations and their approvals, and the
# reads the chat page needs. No settings, rules, computers, devices or pairing.
CHAT_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = tuple(
    (frozenset(methods), re.compile(f"^{API}{path}$"))
    for methods, path in (
        ({"GET"}, "/auth/session"),
        # The roster (names and roles) and renaming oneself; inviting and managing stay admin-only.
        ({"GET"}, "/people"),
        ({"PATCH"}, "/people/me"),
        ({"POST"}, "/people/me/password"),
        ({"GET"}, "/version"),
        ({"GET", "PUT"}, "/notifications/preferences"),
        ({"GET", "PUT", "DELETE"}, "/push/device"),
        ({"GET"}, "/team"),
        ({"GET"}, "/team/jobs"),
        ({"GET"}, f"/team/jobs/{_ID}"),
        ({"GET"}, "/rooms"),
        ({"GET"}, f"/rooms/{_ID}"),
        ({"GET"}, f"/rooms/{_ID}/messages"),
        ({"POST"}, f"/rooms/{_ID}/messages"),
        ({"POST"}, f"/rooms/{_ID}/read"),
        ({"POST"}, f"/rooms/{_ID}/stop"),
        ({"GET"}, f"/rooms/{_ID}/approvals"),
        ({"GET"}, f"/rooms/{_ID}/export"),
        ({"GET"}, "/threads"),
        ({"POST"}, "/threads"),
        ({"GET", "PATCH"}, f"/threads/{_ID}"),
        ({"POST"}, f"/threads/{_ID}/turns"),
        ({"POST"}, f"/threads/{_ID}/stop"),
        ({"GET"}, f"/threads/{_ID}/events"),
        ({"GET"}, f"/threads/{_ID}/events/stream"),
        ({"GET"}, f"/threads/{_ID}/approvals"),
        ({"POST"}, f"/threads/{_ID}/approvals/[A-Za-z0-9_-]+"),
        # Search and attachments are part of chatting. Workspace files need
        # the `files` scope (below) and usage (/usage) stays admin-only.
        ({"GET"}, "/search"),
        # Dictation: which provider would hear a recording, and its words. Consent is required and nothing is stored.
        ({"GET"}, "/threads/audio/capabilities"),
        ({"POST"}, "/threads/audio/transcribe"),
        ({"POST"}, f"/threads/{_ID}/attachments"),
        ({"GET"}, f"/threads/{_ID}/attachments/[0-9a-f]{{32}}"),
        ({"GET"}, "/agents"),
        ({"GET"}, f"/agents/{_ID}"),
        ({"GET"}, "/engines"),
        ({"GET"}, "/engines/[A-Za-z0-9_-]+"),
        ({"GET"}, "/providers"),
        ({"GET"}, "/local/status"),
    )
)


# What the opt-in `files` scope adds to chat: reading a conversation's workspace
# files. Not the folder zip, which stays admin-only.
FILES_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = tuple(
    (frozenset({"GET"}), re.compile(f"^{API}{path}$"))
    for path in (
        f"/threads/{_ID}/files",
        f"/threads/{_ID}/files/content",
        f"/threads/{_ID}/files/raw",
        f"/threads/{_ID}/files/download",
    )
)


# What the opt-in `manage` scope adds to chat and files: creating and editing agents, and creating, editing and
# deleting rooms (and holding or resuming a member). Not deleting agents (archive instead), and not what is
# sensitive in an agent: the handlers refuse the workspace folder, "accept edits", connected apps and the lead
# role for anyone but admin (routers/agents.py). A room holds no such setting: its members keep their own
# approvals, and a post from a device without admin is already marked restricted (routers/rooms.py).
# Also reading routines, their recent runs, and running one now: no creating or editing, and the handlers refuse
# members, run overrides and routines that act without asking (routers/routines.py).
MANAGE_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = tuple(
    (frozenset(methods), re.compile(f"^{API}{path}$"))
    for methods, path in (
        ({"POST"}, "/agents"),
        ({"PATCH"}, f"/agents/{_ID}"),
        ({"POST"}, f"/agents/{_ID}/duplicate"),
        ({"GET"}, "/team/setup"),
        ({"GET"}, r"/team/setup/[^/]+"),
        ({"PATCH"}, r"/team/setup/[^/]+"),
        ({"POST"}, r"/team/setup/[^/]+/(?:approve|decline)"),
        ({"POST"}, "/rooms"),
        ({"PATCH", "DELETE"}, f"/rooms/{_ID}"),
        ({"PATCH"}, f"/rooms/{_ID}/members/{_ID}"),
        ({"GET"}, "/routines"),
        ({"GET"}, f"/routines/{_ID}/runs"),
        ({"POST"}, f"/routines/{_ID}/run"),
    )
)


# Outward MCP gateway: per-tool read/write authorization happens inside the handler (mcp_gateway/access.py).
MCP_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = (
    (frozenset({"POST"}), re.compile(f"^{API}/mcp$")),
)


# Chrome extension companion routes (BL-184).
CHROME_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = tuple(
    (frozenset(methods), re.compile(f"^{API}{path}$"))
    for methods, path in (
        ({"POST"}, "/chrome/presence"),
        ({"POST"}, "/chrome/result"),
        ({"GET"}, "/chrome/commands"),
    )
)


# Event streams that stay open: the middleware ends them when the session stops being valid (auth/live.py).
STREAM_ROUTES: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = tuple(
    (frozenset({"GET"}), re.compile(f"^{API}{path}$"))
    for path in (f"/threads/{_ID}/events/stream", f"/local/tasks/{_ID}/events", "/chrome/commands")
)


# The only writes a read-only viewer may make: their own name and password.
READ_ONLY_OK: tuple[tuple[frozenset[str], re.Pattern[str]], ...] = (
    (frozenset({"PATCH"}), re.compile(f"^{API}/people/me$")),
    (frozenset({"POST"}), re.compile(f"^{API}/people/me/password$")),
)


def read_only_allows(method: str, path: str) -> bool:
    return _matches(READ_ONLY_OK, method, path)


def is_stream(method: str, path: str) -> bool:
    return _matches(STREAM_ROUTES, method, path)


def _matches(rules, method: str, path: str) -> bool:
    return any(method in methods and pattern.match(path) for methods, pattern in rules)


def is_public(method: str, path: str) -> bool:
    return _matches(PUBLIC_ROUTES, method, path)


def required_scope(method: str, path: str) -> str:
    if _matches(CHROME_ROUTES, method, path):
        return "chrome"
    if _matches(MCP_ROUTES, method, path):
        return "mcp"
    if _matches(CHAT_ROUTES, method, path):
        return "chat"
    if _matches(FILES_ROUTES, method, path):
        return "files"
    return "manage" if _matches(MANAGE_ROUTES, method, path) else "admin"


def is_chrome_origin_allowed(method: str, path: str) -> bool:
    """Whether an explicitly trusted chrome-extension://<id> Origin may call this route."""
    if _matches(CHROME_ROUTES, method, path) or _matches(CHAT_ROUTES, method, path):
        return True
    return any(
        method in methods and re.compile(f"^{API}{pattern}$").match(path)
        for methods, pattern in (
            ({"POST"}, "/auth/pair"),
            ({"POST"}, "/auth/logout"),
            ({"GET", "HEAD"}, "/health"),
            ({"GET", "HEAD"}, "/version"),
        )
    )


def has_permission(principal: "Principal | None", permission: str) -> bool:
    """Whether the caller may use a member permission. Anything that is not a signed-in member keeps
    the access its scopes already give it."""
    return principal is None or principal.permissions is None or permission in principal.permissions


def allows(scopes: tuple[str, ...], needed: str) -> bool:
    """Admin reaches everything, including sessions made before `files` existed."""
    return needed in scopes or "admin" in scopes


@dataclass(frozen=True)
class Principal:
    """Who a request acts as. `kind`: desktop (launch token), loopback (trusted
    local request), browser (owner cookie session) or device (paired bearer)."""

    kind: str
    scopes: tuple[str, ...] = field(default=("admin", "chat"))
    session_id: int | None = None
    label: str | None = None
    # Set only by a hosted deployment's resolver (auth/tenancy.py); None on the single-owner server.
    tenant_id: str | None = None
    # Set when a signed-in member (auth/people.py) is acting; None for a paired device,
    # the desktop app, a trusted local request and the owner's sessions that predate people.
    person_id: int | None = None
    role: str | None = None
    # A member who may not send anything (a viewer): the middleware refuses every write.
    read_only: bool = False
    # What a signed-in member may do (auth/people.py); None for everything that is not a member
    # (a paired device, the desktop app, a trusted local request), which has no such limits.
    permissions: tuple[str, ...] | None = None

    @property
    def is_admin(self) -> bool:
        return "admin" in self.scopes
