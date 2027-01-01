# Authentication: owner, members, sessions and paired devices

Suparagent runs agents with access to your machine, so the server must know who
is asking. This document is the design and the operating guide for a
self-hosted install with one owner, who can also invite other people (Members below). The desktop app requires an app account as
well as its local launch-token boundary (see Desktop app below).

## Principals

Every request acts as exactly one of these, decided by the auth middleware
(`backend/app/auth/middleware.py`) before any route runs:

| Principal | How it is proven | Scopes |
|---|---|---|
| `desktop` | The desktop launcher's per-launch token (`X-Suparagent-Token`), checked by `LaunchAuthMiddleware` | admin + chat |
| `browser` | The owner signed in with the passphrase, or a browser paired with a code; an `HttpOnly` session cookie | admin + chat, or chat |
| `member` | A person who joined by invitation and signed in with email and password; an `HttpOnly` session cookie | by role and permissions, never `admin` unless they are an admin |
| `device` | A paired device (phone, script, another computer); `Authorization: Bearer ods_…` | admin + chat, or chat |
| `loopback` | Only when `LOOPBACK_TRUST` allows it: a request from this machine directly to this server | admin + chat |

A browser session is accepted only as its cookie and a device token only as a
bearer header, so a token copied out of one cannot be replayed as the other.

### Scopes

- `admin`: everything, including settings, approval rules, computers, engines,
  devices and pairing.
- `chat`: conversations (create, send, stop, read events, answer approvals) and
  the reads the chat page needs. The list is in `backend/app/auth/policy.py`
  and is an allowlist: a route added later is admin-only until it is listed.
- `files`: opt-in, chosen when the pairing code is made (**Chat and files**; `--scope files`
  on the CLI). It is chat plus reading a conversation's workspace files: list, preview,
  image and download, not the folder zip. `admin` includes it. A chat-only device never
  gains it; the phone must be paired again with a code that has it.
- `manage`: opt-in, chosen when the pairing code is made (**Chat, files and agents**; `--scope manage`
  on the CLI). It is chat and files plus creating, editing, duplicating and archiving agents
  (`POST /agents`, `PATCH /agents/{id}`, `POST /agents/{id}/duplicate`), and creating, editing and deleting
  rooms (`POST /rooms`, `PATCH` and `DELETE /rooms/{id}`) and holding or resuming a room member
  (`PATCH /rooms/{id}/members/{agent_id}`). It does not delete agents.
  The server also refuses, for any device without `admin`,
  an agent's workspace folder, the "Accept edits" approval mode (a device may choose "Ask first" or
  "Plan only", or move an agent to either), connected apps and the team lead role, with `403
  field_requires_admin`. It also lists routines, reads a routine's recent runs and runs one now
  (`GET /routines`, `GET /routines/{id}/runs`, `POST /routines/{id}/run`), without creating or editing them. A run
  takes no input from such a device, its prompt and trigger payload are not returned, a routine with uninterrupted
  access or connected app grants is refused (`403 routine_requires_admin`), and a member is refused all three.
  A duplicate made by such a device gets its own folder and "Ask first" in place
  of "Accept edits". Import, export, notes, skills, computers and team routes stay admin-only.
- `mcp` / `mcp_write`: outward MCP gateway (`POST /api/v1/mcp`, see `docs/MCP_SERVER.md`).
  `mcp` grants read-only access to agents, threads, search and waiting; `mcp_write` adds creating/sending/stopping turns.
  Neither implies `chat`, approvals, settings or Chrome access.
- `chrome`: Chrome extension (`POST /api/v1/chrome/presence`, `POST /api/v1/chrome/result`,
  `WebSocket /api/v1/chrome/commands`, plus `chat` routes for the side panel; see `docs/CHROME_EXTENSION.md`).
  `chrome-extension://<id>` origins are allowed only when explicitly listed in `CHROME_EXTENSION_IDS`.

## The owner

A self-hosted install has one owner and one secret: a passphrase of at least
10 characters. It is stored as a scrypt hash (Python standard library; N=2^16,
r=8, p=1, 16-byte salt), never in clear and never in `.env`.

Setting it:

- **First run, on the server itself.** The web UI shows "Set the owner
  passphrase" when none is set and the browser is on the same machine
  (loopback socket, loopback `Host`, no proxy headers). This is refused from
  anywhere else, because whoever reached a fresh remote server first would
  otherwise own it.
- **From the server's shell**, at any time (this also replaces a forgotten
  passphrase and signs the owner's browsers out; paired devices and invited
  members keep working):

  ```sh
  cd backend
  uv run python -m app.auth.cli set-passphrase          # prompts twice
  echo 'my long passphrase' | uv run python -m app.auth.cli set-passphrase --stdin
  ```

The same CLI opens pairing codes (`pairing-code [--scope chat]`), lists devices
(`devices`) and revokes one (`revoke ID`). A shell on the server is the
authority, as it already is for `backend/.env`.

## Members

A server install can be shared. Besides the owner, other people join by invitation and work in the
same workspace: they see the same agents, rooms and conversations, each signed in as themselves.
Members are for server installs. The desktop app is one person on their own machine and refuses
every `/people` route (`409 people_unavailable`). Everything here lives in the workspace's own
database; there is no separate account service.

### Roles and permissions

| Role | Can |
|---|---|
| `owner` | Everything. Set the install up; the only one who can make an admin, allow standing rules, or hand the workspace over. One per workspace. |
| `admin` | Everything the owner can, except the owner-only items above. Manages people, devices and settings. |
| `member` | What they were invited with (below). Never `admin`, so their messages stay "restricted" like any other non-admin sign-in, and agent configuration is refused as for a paired device without `admin`. |
| `viewer` | Reads conversations and rooms. Every write is refused (`403 read_only`), except their own name and password. |

A member's permissions are chosen when they are invited and can be changed later; the change applies
on their next request, because their rights are read from the database on every request, not from
the session.

| Permission | Allows | Scope it maps to |
|---|---|---|
| `chat` | Send messages to agents and in rooms. Without it the member is read-only. | `chat` |
| `files` | Read a conversation's workspace files. | `files` |
| `approve` | Allow or deny a command an agent asks about, one at a time. | (checked by the approval route) |
| `rules` | Save a standing "always allow" rule. It applies to everyone in the workspace. **Only the owner can grant it.** | (checked by the approval route) |
| `agents` | Create and edit agents and rooms. | `manage` |

The presets are **Member** (`chat`, `files`, `approve`, `agents`), **Reply only** (`chat`), **Viewer**
(none) and **Admin** (all). Without a choice a member gets the Member preset. Without `rules`, a
member's "always allow" still counts once but saves no rule. Paired devices are a separate system and
keep the scopes they were paired with.

### Joining and signing in

1. An admin creates an invitation (Settings → Account & privacy → People). The server returns a link
   once, `…/join/#token=…&email=…`; only a hash of the token is stored. Send it to the person yourself:
   the server sends no email. The secret is in the URL fragment, so it never reaches a server log, and
   the page removes it from the address bar.
2. The invitation is bound to that email address, works once, expires after seven days, and can be
   revoked. A new invitation for the same address replaces the open one. An expired, used, revoked or
   wrong-email invitation all fail the same way (`400 invite_invalid`), and a wrong email does not
   use the invitation up.
3. The person chooses a name and a password (at least 10 characters) and is signed in. They sign in
   again with their email and password ("Team member? Sign in with your email" on the sign-in page).
   Wrong passwords are rate-limited and locked out like the owner passphrase.

The owner still signs in with the passphrase and appears in the roster as a person. To hand the
workspace over later, the owner first adds an email and password to their own account (Settings →
People → Your account, confirmed with the passphrase).

### Removing, changing and handing over

- **Removing** a person revokes all their sessions and ends their open event streams at once (and,
  with several server processes, at the next recheck, within 15 seconds). Their history keeps their
  name. Inviting the same email again brings the same person back.
- A member changes their own password (other sessions are signed out) and name; nobody changes their
  own role or permissions, and nobody removes themselves or the owner.
- **Handing over** (`POST /people/transfer`, owner only, confirmed with the passphrase) makes another
  member the owner and the old owner an admin. The owner passphrase is replaced with one nobody
  knows, so the old owner's passphrase cannot sign in as the new owner; whoever runs the server sets
  a new one with `python -m app.auth.cli set-passphrase`. Both people need an email and password
  first, because the passphrase is no way back in for either.
- Membership changes are recorded: invitations, joins, role and permission changes, removals,
  password and credential changes, and hand-overs (`GET /people/audit`, admins only).

### What members see

Admin-only pages are hidden from members and their requests are refused: routines, workflows, apps,
usage, notifications and "needs you" items, memory, settings, devices and people management.
Notification settings are one setting for the whole workspace, so only an admin changes them. Agents
are told whose message they are answering once more than one person is in the workspace (rooms always
carry the author), and agent memory does not learn from anyone but the owner as if they were the owner.
Each turn and each approval records which member sent or answered it, by the name they had then.

## Sessions

Signing in creates a session row (`auth_session`): kind, label (from the
User-Agent, or the name given when pairing), scopes, created, last seen,
expiry, revoked. Only the SHA-256 digest of the 256-bit token is stored.

- Lifetime 30 days, extended on use while less than 15 days remain, never
  beyond 180 days after it was created. "Last seen" is written at most once a
  minute.
- The cookie is `od_session`, `HttpOnly`, `SameSite=Lax`, `Path=/`, and
  `Secure` when the request is HTTPS (directly, or `X-Forwarded-Proto: https`
  from a proxy the server believes: loopback, or an address in `TRUSTED_PROXIES`).
- Signing in again in the same browser revokes that browser's previous
  session. Signing out revokes the current one.

### CSRF

A cookie is sent automatically, so every cookie-authenticated request that is
not `GET`/`HEAD`/`OPTIONS` must carry `X-CSRF-Token`. Its value is derived
from the session token (`SHA-256("csrf" || token)`), so nothing extra is
stored; the page learns it only from `GET /api/v1/auth/session` (or the
sign-in response), which a page on another origin cannot read because of CORS.
The custom header also forces a CORS preflight, which only `FRONTEND_ORIGINS`
pass. Bearer requests need no token: nothing ambient carries a bearer header.

The routes that run before a session exists (setup, login, pairing exchange)
accept only `application/json`, which a cross-site HTML form cannot send
without a preflight. That closes login CSRF.

## Pairing a device

1. The owner, signed in with `admin`, opens **Settings → Devices** and chooses
   **Create pairing code** (or runs the CLI). The server returns an 8-character
   code from a 31-symbol alphabet without look-alikes (about 2^39.6), shown as
   `ABCD-EFGH`, with a QR code of `<web UI>/pair#code=ABCD-EFGH`. The code is
   carried in the URL fragment, so it never reaches a server log. For a
   chat-only, chat-and-files or chat, files and agents code the screen shows a second QR code and link for the
   [phone app](MOBILE.md), `suparagent://pair?server=<API address>#code=ABCD-EFGH`. The address is the web UI's when the
   backend serves the UI, and the API's own address when the UI is a separate dev server.
2. On the device, scan the QR or open `/pair` and type the code. A browser
   exchanges it for its own session cookie; any other client
   (`POST /api/v1/auth/pair` without `"cookie": true`) receives a bearer token
   **once**, to keep in its own secret storage. The phone app takes the token
   path. It accepts a chat-only or chat-and-files session: for one with `admin` it calls
   `POST /api/v1/auth/logout` with the new token, which revokes it, and refuses.
3. The code is single use (consumed atomically: of two simultaneous
   redemptions only one wins), expires after 5 minutes, and is stored only as
   a SHA-256 digest. At most 5 codes are open at a time.

Guessing is bounded three ways: 10 wrong codes from one address lock that
address out for 10 minutes; 10 wrong codes in total, from anyone, while codes
are open kill every open code; and all auth endpoints are limited to 30
requests a minute per address.

### Revoking

**Settings → Devices** lists every signed-in browser and paired device with
its scope, created and last-seen times, and marks the current one. **Revoke**
takes effect on the next request: the token is refused with `401
session_invalid`, and a revoked credential never falls back to loopback trust.
Revoking the current browser signs it out.

## Host, Origin and DNS rebinding

- `TRUSTED_HOSTS` (default `localhost,127.0.0.1,[::1]`) lists the host names
  the server answers to. A request whose `Host` header is missing, repeated or
  not listed gets `421 untrusted_host`, before anything else, on every path.
  That defeats DNS rebinding: a hostile page can point its own name at
  127.0.0.1, but its requests then carry its own name. A `*.example.com` entry
  matches subdomains. Add your public name when self-hosting.
- An `Origin` header, when present, must be one of `FRONTEND_ORIGINS` or the
  server's own origin, and its host must also be trusted; otherwise `403
  untrusted_origin`.

## Loopback trust

`LOOPBACK_TRUST` decides whether a request made on this machine needs a sign-in:

| Value | A request with no credential from this machine |
|---|---|
| `off` (default) | must sign in, like any other |
| `programs` | is the owner if it is not from a browser (no `Sec-Fetch-Site`, `Sec-Fetch-Dest` or `Origin`); browsers still sign in |
| `all` | is the owner, browsers included (development only) |

"From this machine" means all of: the socket peer is a loopback address, the
`Host` is a loopback name, the request has none of `Forwarded`,
`X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` or `X-Real-IP`, and
any `Origin` is a loopback origin. A reverse proxy or tunnel on the same
machine connects from loopback, so its forwarding headers are exactly what
cancels the trust; a proxy that strips them must not be used with
`programs`/`all`.

The tradeoff: with `programs`, `curl` and scripts on the machine need no
token, but so does every agent running there with shell tools, which could
then change settings or answer its own approvals as the owner. With `all`, any
web page you open could do the same through your browser, limited only by the
Host/Origin checks. `off` costs one sign-in per browser and a paired token for
scripts, and is the default.

## Desktop app

The launcher still attaches a per-launch token to every request. The token
keeps the local API private to that app window; it does not identify an email
account. `DesktopAccountMiddleware` separately requires a verified app account
before allowing workspace API requests. Account status and email-code routes
remain reachable inside the token-protected app window so the user can sign in.

The local proxy contacts the account service over HTTPS, keeps its device token
encrypted using the profile key, and returns account status without the token.
A profile is bound to its first verified account after explicit confirmation;
a different account cannot open that profile's agents and conversations.

**Sign in with Google.** `POST /desktop-account/google` opens the person's own browser (Google refuses
embedded windows) at the account service, and waits up to 10 minutes. Before it opens the browser the
proxy starts a one-shot listener on `127.0.0.1` (random port; `Host` must name that address, `GET` only,
one path, a fixed page that never repeats the request) and sends the port, a PKCE challenge and a random
nonce. After Google, the service redirects the browser to that listener with a signed grant that is valid
for 2 minutes and works once. The proxy trades the grant plus its secret verifier, which never leaves the
process, for the same device session an email code gives, so a link sent to someone else cannot hand its
session to the sender. The same profile-binding and local-data confirmation rules apply.
`POST /desktop-account/google/cancel` ends a wait. If the account service has Google turned off, the
button reports that and the email code remains.
Returning to the same account preserves those local files. "Reset this profile" and "Delete my account" (typed confirmation, refused while a task runs) are the only paths that erase them: local data first, then the account binding; deletion first deletes the cloud account via `DELETE /accounts/desktop/account` and fails closed. Engine CLI credentials outside the profile are not touched. Sign-out clears the
local session and attempts remote revocation; existing agents and engine
credentials are retained. Active turns must be stopped before sign-out. Scheduled
local work and memory upkeep are paused while signed out or unable to validate
the account. Session validation is cached for at most 60 seconds and never beyond
expiry; after that, an unavailable account service fails closed.

**Hosted workspace in the desktop app.** The desktop window can show a paid
account's cloud workspace (`https://suparagent.ai/app`) next to the local one:
Settings → Account → "Open hosted workspace", or Workspace → Hosted workspace
(Cmd/Ctrl+2; Cmd/Ctrl+1 returns to local). It is a separate sandboxed view with
no preload, Node access, launch token or IPC, and its own persistent session
partition, so hosted cookies never mix with the local app. The desktop account
token is never sent to it: you sign in to the hosted workspace separately with
your hosted account email and password, and the hosted service keeps deciding
plan, usage limits, sleep and wake. Hosted sign-out (Workspace menu) clears only
that partition. It does not sign out the desktop account or touch local data,
and signing out of the desktop account or resetting the profile does not touch
the hosted workspace or account. Nothing is copied between local and hosted.
While the hosted view is shown, the app reads the hosted status endpoint about
once a minute (read-only; it never wakes the sandbox). The feature is on by
default; set `SUPARAGENT_HOSTED_WORKSPACE=0` to turn it off. Single sign-on from
the desktop account is not built. See the
[plan](https://github.com/Anil-matcha/open-dots-cloud/blob/main/docs/specs/hosted/desktop-hosted-workspace-plan.md).

**Exporting history.** Settings has "Export my history", which downloads a ZIP
from `GET /api/v1/history/export` (agents, conversations as per-thread event
files, attachment names and hashes, and a manifest with a format version). It
is owner scoped, needs a signed-in account like every other `/api/v1/` route,
is limited to 256 MB of JSON and 120 seconds, and runs one at a time. It leaves
out engine credentials, the desktop device token, provider session state,
approval records and attachment file contents. Tool output inside conversations
is included as stored, so treat the file as private. There is no import yet.

This requires the matching account-service endpoints to be deployed. The account
service is separate from the standalone self-hosted passphrase flow, which
retains its existing policy. See [first-run setup](specs/onboarding/first-run.md)
for the user flow and deployment/qualification limits.

## Phone access (desktop app)

Off by default. **Settings → Account & privacy → Devices → Turn on phone access** makes the desktop backend open a
second listener on this computer's private IPv4 address (10/8, 172.16/12 or 192.168/16), port 47821, beside the
loopback one the app window uses. It follows the address when the network changes, and closes when turned off or when
the app quits. The choice is kept in `phone-access.json` in the app's data folder.

The listener (`backend/app/desktop/phone_access.py`) is narrower than a self-hosted server:

- Only the routes behind the `chat`, `files` and `manage` scopes, plus status, health, version, pairing and sign-out,
  are served. Everything else answers 404, including the app's own pages and all admin routes.
- Only a paired device's bearer token signs in. There are no cookies and no loopback trust, the launch token means
  nothing there, and a session with `admin` is refused.
- `Host` must be the numeric address and port (DNS rebinding), and a page from another origin is refused.
- The app account must still be signed in on the desktop.

Extras are separate switches, all off by default:

- **Keep this computer awake** stops idle sleep while phone access is on (`caffeinate`, `systemd-inhibit` or the
  Windows execution state). It ends with the app, and does not stop sleep from closing a laptop lid.
- **Use it away from home with Tailscale** asks the installed Tailscale to serve `https://<computer>.<tailnet>.ts.net:47821`
  (`tailscale serve`, never Funnel) to a second listener on `127.0.0.1:47822` with the same rules. The tailnet needs
  HTTPS certificates turned on. Turning it off, or quitting the app, removes only that port's serve entry.
- **Use it from anywhere through the Suparagent relay** connects outwards to the account service, which gives an HTTPS
  address and passes each phone request down to the desktop (`app/desktop/relay_access.py`), where it goes through the
  same gate and needs the same paired token. The relay ends TLS, so it can read messages, files and the token in
  transit. It needs the hosted service to offer it; it is not deployed yet.

The phone app can also search its own Wi-Fi for the desktop app: it asks each address the public status question and
sends nothing else. An answer is only a suggestion, so check the address; scanning the QR code avoids the question.

The local connection is plain HTTP: anyone who can watch that network can read it, the device token included, so use it only
on a network you trust. Revoke a phone in the same Devices list.

## Web identity (Telegram and guest ids)

The web UI used to keep its identity (a Telegram user id, or a `web_…` guest
id) in the browser's `localStorage` and send it with each request; the server
believed it. Now the identity is stored on the owner row and returned by
`GET /api/v1/auth/session` as `user_id`:

- **Telegram:** the link-code flow is unchanged (the bot claims the code), but
  the page then calls `PUT /api/v1/auth/identity {"link_code": …}` and the
  server copies the user id from the link record it saw claimed (within an
  hour). The browser no longer supplies the id.
- **Continue without Telegram:** `PUT /api/v1/auth/identity {"guest": true}`;
  the server makes the `web_…` id.
- **Start over:** `DELETE /api/v1/auth/identity`.

### Migrating an existing browser

After the first sign-in, if the browser still has the old `vadoo_user_id` key
and the server has no identity yet, the page sends it once as
`{"legacy_user_id": …}` (accepted only in the old formats, and only while
unset) and deletes the key. Tasks, schedules and sandboxes made under that id
are therefore still yours. If the server already has an identity (another
browser migrated first), the server's wins and the local key is simply
removed. Only the signed-in owner can do this; in a single-owner install every
id on the server is the owner's anyway.

## Hosted workspace grants

A hosted deployment can put a control plane in front of this server that signs people in and owns who belongs to
which workspace. Set `HOSTED_WORKSPACE_ID` and `HOSTED_GRANT_PUBLIC_KEYS` (JSON: key id to base64url Ed25519 public
key, or `kid=key,kid=key`) and every request must then carry `X-Dots-Grant`: a token of at most 60 seconds, signed by the control plane
for exactly this workspace (`aud`), naming the person (`sub`, `name`, `email`), their `role` and, for a member,
`perms`. The server holds only public keys, so it cannot mint grants. A missing, expired, tampered, wrong-workspace
or wrong-key grant is refused with 401; cookies, device tokens and loopback trust are not consulted (health and
routine-webhook routes stay public, each with its own secret).

The person is mirrored into the people table by `external_id`, so attribution, the roster and history work as for
local people, and rights follow the grant's role and permissions on every request. Inviting, role changes, removal,
ownership transfer and member passwords return 409 (`managed_by_workspace_owner`): the control plane is
authoritative. The server cannot see a removal, so the control plane ends a removed person's open streams. With
neither setting present nothing changes for self-hosted installs or the desktop app.

In this mode `GET /auth/session` reports `kind: "grant"`. Settings shows the control plane's list of people (names and roles) instead of the local people controls, and hides device pairing, because a pairing code could not be used without a grant. A hosted build also shows a workspace switcher at the top of the sidebar: it asks the account service (`/api/v1/accounts/workspaces`, same origin) which workspaces the person belongs to, with their role; choosing one asks the service to switch, then reopens the page last open in that workspace. It is hidden when the service does not answer, so the desktop app and self-hosted installs never show it. Unsent drafts and the last page are kept per workspace in browser storage.

**Keys.** `HOSTED_GRANT_PUBLIC_KEYS` is JSON (`{"k1": "<key>"}`) or `kid=key,kid=key` (easier in an env file). A key is the base64url raw 32-byte Ed25519 public key. The server accepts several key ids at once, so a rotation does not lock anyone out: publish the new key next to the old one, wait until every workspace trusts both, switch the account service to sign with the new id, and remove the old id once tokens signed with it have expired (at most 60 seconds plus a 30-second skew allowance).

**What a grant contains.** `iss` (`dots-control`), `aud` (the workspace id, which must equal `HOSTED_WORKSPACE_ID`), `sub` (the person's id in the account service), `role`, `name`, `email`, `iat`, `exp`, `jti`, and for a member optionally `perms`. The header is `{"v": 1, "kid": ...}`; the algorithm is not read from the token.

## Endpoints

All under `/api/v1`.

| Method and path | Who | Purpose |
|---|---|---|
| `GET /health` | public | liveness |
| `GET /auth/status` | public | owner configured, setup allowed here, desktop, signed in |
| `POST /auth/setup` | public, this machine only, first run | set the passphrase, sign in |
| `POST /auth/login` | public | passphrase → session cookie |
| `POST /auth/logout` | public | revoke the presented cookie or bearer |
| `GET /auth/session` | chat | who am I, scopes, `user_id`, `csrf_token` |
| `GET`, `PUT`, `DELETE /push/device` | chat, paired device only | this phone's push alerts ([phone app](MOBILE.md#alerts)) |
| `POST /auth/pairing-codes` | admin | open a one-time code |
| `POST /auth/pair` | public | code → cookie session or bearer token |
| `GET /auth/devices` | admin | list sessions and devices |
| `DELETE /auth/devices/{id}` | admin | revoke |
| `PUT`/`DELETE /auth/identity` | admin | set or clear the web identity |
| `POST /auth/invites/accept` | public | invitation token, email, name, password → member session |
| `POST /auth/people/login` | public | email and password → member session |
| `GET /people` | chat | the roster (names and roles; addresses only for admins) |
| `PATCH /people/me`, `POST /people/me/password` | chat | rename yourself, change your password |
| `POST`/`GET /people/invites`, `DELETE /people/invites/{id}` | admin | invite, list and revoke invitations |
| `PATCH`/`DELETE /people/{id}` | admin | change a member's role or permissions, remove a member |
| `POST /people/transfer` | owner | hand the workspace to another member |
| `GET /people/audit` | admin | the membership history |
| `GET`, `PUT`, `DELETE /integrations/composio…` | admin | the owner's Composio key, and connecting, listing and disconnecting apps |

Also public, with their own credential: `POST /permissions/check/…` (Boat's
`HOOK_TOKEN`) and `POST /hooks/{id}` (a routine's webhook secret). Everything
else, including `/docs`, needs a session.

Errors are `{"detail": {"error_code": …, "message": …}}`. The codes a client
acts on: `auth_required`, `session_invalid` (sign in or pair again),
`csrf_failed` (reload), `scope_denied`, `read_only`, `permission_denied`, `owner_only`, `invite_invalid`, `untrusted_host`, `untrusted_origin`,
`locked_out` and `rate_limited` (with `Retry-After`).

## Self-hosting checklist

For one server that serves its own pages (`python -m app.server`), follow [SELF-HOSTING.md](SELF-HOSTING.md): set
`SUPARAGENT_PUBLIC_URL=https://dots.example.com` and that name is trusted, with no `FRONTEND_ORIGINS` needed because the
pages and the API share one origin. Forwarded headers (`X-Forwarded-For`, `X-Forwarded-Proto`) are believed only from the
addresses in `TRUSTED_PROXIES`, which is loopback unless you name more (see "Who is believed to be the proxy" there). The list below is for the older layout where the web UI and the API are
served separately.

1. Put a TLS proxy in front (Caddy, nginx, a tunnel) so the cookie is
   `Secure`; over plain HTTP on a LAN it travels in clear.
2. `TRUSTED_HOSTS=localhost,127.0.0.1,[::1],dots.example.com`
3. `FRONTEND_ORIGINS=https://dots.example.com` (where the web UI is served),
   and build the web UI with `NEXT_PUBLIC_API_BASE_URL` pointing at the API.
   Serve both from the same site (same host, or subdomains of one domain) so
   the `SameSite=Lax` cookie is sent.
4. Set the passphrase with the CLI on the server, sign in, then pair your
   phone from **Settings → Devices**.
5. Leave `LOOPBACK_TRUST=off` unless you understand the tradeoff above.

## Limits

- One workspace and one owner. The owner can invite other people as members
  (see Members above), but there is still no per-person data separation: they
  share the same agents, conversations, files and memory, and an install has
  no separate workspaces to switch between. There is no per-agent visibility,
  no invitation email and no password recovery for a member (an admin removes
  and re-invites them). Paired devices and the desktop app act as the owner
  within their scope. The `user_id` that older routes take as a parameter is
  not cross-checked against the session.
- Sign-in and pairing lockouts are saved to small files next to the database
  (desktop profile folder, SQLite folder, or `AUTH_LIMITS_DIR`), so a restart
  keeps them; with PostgreSQL and no `AUTH_LIMITS_DIR` they stay in memory. The
  per-minute request limit is always in memory, and several worker processes
  each count separately. Run one backend process, or put a rate limit in the
  proxy too.
- Session length: `AUTH_SESSION_DAYS` (default 30, 1 to 90) sets how long a
  session lasts without use; each use renews it, up to a 180-day cap.
- No email sign-in, no passkeys, no second factor.
- A paired `admin` device is as powerful as the owner. Pair phones with `chat`
  unless they need settings, and revoke a lost device at once.


## Connecting Claude from Settings

An owner can start Claude sign-in under Settings → Engines when its CLI is
installed. The server runs the CLI's own `auth login` command; only an HTTPS
sign-in URL on an explicitly allowed provider host is shown. Paste the code
from that page into Settings. The code is handed to the same child process
once, never saved or returned in status/error responses. Success requires the
CLI's JSON `auth status` to confirm a signed-in account. An existing signed-in
account is preserved.

Start, status, code submission and cancellation are bound to the initiating
owner session. Browser writes require CSRF protection; chat-scoped paired
devices cannot access these routes. Each account folder allows one app-managed
login at a time. Flows expire after five minutes and are stopped during backend
shutdown. Flow state lives in one backend worker; refreshing Settings loses
the handle, and multiple workers require session affinity. Signing out and
switching accounts remain terminal operations. Real-account, Windows and
installed-app verification have not been run for this flow.
