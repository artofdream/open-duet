# Phone app

A phone app for your Suparagent desktop app or the server you run yourself. It pairs as a
chat-only device, so you can read and start conversations, watch answers arrive,
stop one, and allow or deny a tool call from your phone. The server keeps
everything: agents, conversations, keys and files stay on it.

**Status: early, source only.** There is no App Store or Google Play release and
no installer yet; you run it from a source checkout (below). It has been tried on
an Android emulator in Expo Go, not on iOS or a physical phone. See
[what has been checked](#what-has-been-checked).

## What it does

- **Pair** with your server by scanning a QR code (the main way) or typing the server
  address and a pairing code. The screen lists the three steps. As you type the address the
  app asks the server's public status route, before any code is sent, whether it found a
  server, cannot reach it, was refused, got something that is not a Suparagent server, or
  reached one with no owner account yet; Connect stays available either way. After pairing the
  list says once which server this is and what the phone can and cannot do, until you dismiss
  it. A list that cannot load has a Try again button.
- **Conversations.** List your conversations, start a new one, open one to read its
  history. If you have agents, **New conversation** first asks which to use: the
  server's default (Claude), or one of your agents, each shown with how it asks
  before acting (Ask first, Accept edits, or Plan only). The list names the agent a
  conversation was started from.
- **Agents.** A phone paired with a **Chat, files and agents** code (see below) shows **Agents**
  in Settings: your agents with their approval mode, a **New agent** button, and a ⋯ menu
  to duplicate, pin or archive one (archived ones come back with **Show archived**). The
  editor has the web app's fields: name, title, description and instructions (limited to
  24,000 bytes), engine and model, a fallback engine, how the agent asks before acting,
  and whether it uses notes (with starter notes for a new agent). On the phone an agent can
  be **Ask first** or **Plan only**; **Accept edits**, the workspace folder, connected
  apps, skills, notes, computers, the team lead role and deleting an agent are web-only,
  and the server refuses them from a phone. A copy made on the phone gets its own folder
  and **Ask first**, even from an agent set to Accept edits. After a save, a new model or
  approval mode applies to conversations already started from their next message, while
  new instructions in practice reach only conversations started afterwards.
- **Chat.** Send a message and watch the answer as it is written, with one-line
  tool steps. **Stop** ends a running answer. If the connection drops, the app
  reconnects and carries on from the last event it saw. Answers are shown as
  Markdown (headings, lists, tables, bold, italic, code, quotes, links). A wide table
  scrolls sideways so no column is cut off. There is no HTML, and only `http` and
  `https` links can be tapped; they open in your browser.
- **Queued messages.** While an answer runs you can write the next message; it waits above the box
  and is sent when the answer ends. The phone holds it, not the server, so it is sent only while that
  conversation is open on the phone. A message written while the connection is down waits the same way.
  If the connection broke during a send, the phone cannot know whether the server got it: it says so and
  never sends it again by itself. Check the conversation, then choose **Send again** or **Discard**.
- **Offline reading.** The phone keeps the conversation list and the newest 200 entries of the last 20
  conversations you opened, and shows them while the server cannot be reached. They and unsent messages are
  stored in the app's own storage, without extra encryption, and are deleted when you sign out or the phone
  is revoked (a revoked phone that is offline keeps them until it next reaches the server). Attached images
  are not saved, and new conversations, rooms and file uploads need a connection.
- **Routines.** A phone paired with **Chat, files and agents** shows **Routines** in Settings: each routine
  with its schedule, and on a tap its recent runs and **Run now**. A run opens its conversation. A routine with
  uninterrupted access or connected app grants can only be started from the web app. Creating, editing and
  pausing stay there too. Checked by automated tests only, not on a device.
- **Cards.** What the web app draws as a card shows on the phone too. A request to sign in, to connect an app
  or to turn a setting on says what is needed and to do it on your computer. Check-backs, automatic continues,
  delegated work, team notices and routine or skill changes show what happened. A page, chart or table an agent
  made shows its title; open it on your computer. A proposed team change shows every field it would set, with
  **Approve** and **Decline** on a phone paired with **Chat, files and agents**.
- **Continue.** When the last answer stopped because the engine went quiet, ran out of time or hit its length
  limit, **Continue** under it sends "Continue where you left off."
- **Chat look.** A conversation's header shows the agent's picture, the title and the agent's
  name. Your messages are a neutral bubble and the agent's answers are plain text, as on the web.
  A round button appears over the corner while you are scrolled up from the newest message and
  takes you back to it. Every tappable control is at least 44 points.
- **Look.** The colors, corner radii, typeface (Inter and Geist Mono) and agent colors are the web
  app's, in the light and dark looks. An agent is shown as a circle with its first letter on its own
  color, as on the web; a plain chat gets a chat glyph. A test reads the web stylesheet and fails when a
  phone color or radius differs from the web's.
- **Search.** The **Search conversations** box on the list searches the titles
  and the messages of your conversations (what you wrote and what the agent
  answered). Every word you type must appear in one title or message; it starts
  after two letters and a short pause. Results are marked where the words match,
  are loaded a page at a time as you scroll (oldest conversations included, not
  only the newest 100), and a tap opens the conversation at the matching message,
  or the room for a room message. It uses the server's `GET /api/v1/search`
  (chat scope), which pages with `offset` since this version of the server.
- **Files.** **Files** in a conversation's header opens that conversation's workspace: folders
  and files with their sizes. A text file shows its start (the first 256 KB), an image is
  drawn, and any file can be shared: **Share or save** downloads it and opens the phone's
  share sheet (which also offers Save to Files or Drive). Secret files are listed as locked and
  never opened. This needs a phone paired with a **Chat and files** code; a chat-only phone
  is told to pair again with one. It uses `GET /api/v1/threads/{id}/files`, `/content`,
  `/raw` and `/download` (the `files` scope); the zip is not offered.
- **Attachments.** The **+** button next to the message box attaches photos
  (PNG, JPEG, GIF, WebP up to 10 MB) and text files (up to 1 MB, the types in
  [everyday features](EVERYDAY.md)), up to 8 per message. Files upload as you pick
  them, you can remove one before sending, and a file the server refuses is named
  with the reason while the others still attach. Photos use the system photo
  picker and files the system file picker; attaching asks for no camera or
  microphone permission. Sent photos show as thumbnails in the
  conversation.
- **Voice.** The microphone button in the message box records up to five minutes and puts the
  words in the box; you still press Send. The first time in each app session the phone names who
  will transcribe (local Whisper on your server, or OpenAI with your server's key) and asks you to
  agree. The recording goes to your server, which stores neither it nor the words; the phone
  deletes its copy. Your server needs ffmpeg and one of those two. **Read aloud** under an answer
  uses the phone's own voice; code blocks are skipped. There are no voice calls. Not yet tried on
  a device.
- **Share into the app.** Share text, a link, images or text files from another app
  and choose a new or recent conversation. Nothing is sent until you tap **Send**, and
  **Cancel** drops it. The same size and type limits as attachments apply. This needs a
  built app, not Expo Go.
- **App lock.** **App lock** in Settings asks for your fingerprint, face or passcode when
  the app opens, and again after 30 seconds or more away. It is off by default and only
  hides the app on this phone; it does not hide the preview in the app switcher.
  "Sign out instead" on the lock screen forgets the server.
- **Dark theme.** The app follows the phone's light or dark setting. There is no
  switch of its own. Text and background pairs are checked for contrast in both
  looks. Only checked by tests so far, not by eye on a device (see below).
- **Approvals.** When an agent asks to run a tool, the oldest waiting request is
  pinned above the message box with every input of the call, so you see exactly
  what would run. Allow or Deny. The first answer wins; a request already answered,
  expired or cancelled is refused with an explanation.
- **Rooms.** **Rooms** (top left of the conversation list) lists the rooms on your
  server, with an unread mark and who is working. Open one to read it as it
  happens, post to it, and tag agents with `@` (buttons add the names; `@everyone`
  asks all of them). **Stop** ends what the agents are working on. When an agent
  in the room asks to run a tool, the request is pinned with that agent's name
  and you Allow or Deny it, as in a conversation. **Details** (top right of a room)
  shows its shared instructions, how replies are routed and who is in it. A phone paired
  with **Chat, files and agents** can also make rooms (**New room** on the Rooms
  screen), change a room's name, members (1 to 12), shared instructions and who
  answers without a tag, hold or resume a member, and delete a room after typing its
  name. A removed member's queued replies are skipped and a member who is working must
  be stopped first. A chat-only phone cannot do these; use the web app.
- **Settings.** The server address, this phone's name and its access (chat only),
  and **Sign out and forget this server**, which also asks the server to end the
  session. If the phone cannot reach the server at that moment, it only forgets
  the token on the phone; revoke it in **Settings → Devices** on the web app.

It does not do: adding to an answer while it is running (a message waits for it to end), signing in to
sites or connecting apps, cancelling a check-back, deleting agents, engine or settings management, creating
or editing routines, exporting a room, or more than one server. [Alerts](#alerts) are opt-in and have not
been tried on a real phone.
"Always allow" rules are not offered; use the web app for those.

## Alerts

**Settings → Alerts** is off until you turn it on. Your server then checks every few seconds and
sends an alert when a tool call waits for approval, or a turn you started finishes or fails.
The alert holds a fixed sentence and the conversation's number, never a title, prompt, file name or
tool input. It travels from your server to Expo's push service (`exp.host`) and on to Apple or
Google, so your server needs outbound HTTPS, and those services see the push token and that an alert
happened. Tapping it opens the conversation; you approve there. Signing out or revoking the phone
ends the alerts. Delivery is best effort. Hosted workspaces have no alerts yet.

Alerts need an installed build: Expo Go on Android cannot receive them. To make one, run
`npx eas-cli init` in `mobile/` (your own Expo account, which adds the project id to `app.json`),
set up push credentials with `npx eas-cli credentials` (an FCM key and `google-services.json` for
Android, an Apple push key for iOS), then `npx eas-cli build --profile preview`. None of this has
been run, and no alert has been received on a phone.

## What your server needs

- **HTTPS, or plain HTTP on your own network.** The phone sends a token with every
  request, so it connects over HTTPS, using a reverse proxy with a certificate or
  Tailscale Serve; see [self-hosting](SELF-HOSTING.md). The one exception is plain
  `http://` to an address on your own network: `localhost` and `127.x`, `10.x`,
  `172.16`-`172.31.x`, `192.168.x`, `169.254.x`, IPv6 `::1` and `fc00::/7`, and
  `.local` names (the Android emulator's `10.0.2.2` counts). Any other `http://`
  address is refused, even a name that points at a private address, and so is the
  `100.64.x.x` range that Tailscale uses. Pairing and Settings then say the
  connection is not encrypted: anyone on that Wi-Fi network could read your chats.
  The address must also be in `TRUSTED_HOSTS`. Plain HTTP was tried on Android in
  Expo Go; a release build and iOS have not been tried.
- **Agents turned on.** Conversations need `LOCAL_EXECUTION_ENABLED=true` on the
  server. Without it the app says "Your server has agents turned off".
- **Your address in `TRUSTED_HOSTS`** (see [authentication](AUTH.md)). Otherwise the
  server answers 421 and the app says it does not accept the address.

## Pair the phone

**With the desktop app** (no server of your own needed): open **Settings → Account & privacy → Devices**, choose
**Turn on phone access**, then **Create pairing code**, and scan the QR code with the phone app. The phone must be on
the same network, and the computer awake with the app open. See [phone access](AUTH.md#phone-access-desktop-app),
including what plain HTTP exposes,
the keep-awake, Tailscale and relay switches, and **Find my computer on this Wi-Fi**. Not yet tried from a packaged desktop app with a real phone.

**With your own server:**

1. In the web app, open **Settings → Devices**, set Access to **Chat only**, and
   choose **Create pairing code**. A chat-only code shows a second QR code and link
   for the phone app (`suparagent://pair?server=…#code=…`) beside the browser one.
   You can also run `python -m app.auth.cli pairing-code --scope chat` from the
   server's `backend/` folder (see [self-hosting](SELF-HOSTING.md#pair-your-phone)).
2. In the app, scan the QR code, or type the server address and the code.
3. Check the address the app shows, and tap **Connect**. A scanned or opened link
   only fills in the fields; it never connects by itself.

The code works once and expires after five minutes. The app checks the code's
format first, so a typo does not count as a wrong guess toward the lockout.

The app accepts a **Chat only**, **Chat and files** or **Chat, files and agents** code (choose
the second to open files the agents made, the third to also create and edit agents; it
includes file access). If it is handed a full-access one, it
refuses it and signs that session out on the server, so no full-access token is
left behind. The token is kept in the phone's secure storage (Keychain on iOS,
Keystore-backed storage on Android), on that device only. Revoke a phone any time
in **Settings → Devices**; the app notices and returns to pairing.

## If something goes wrong

| The app says | What to do |
|---|---|
| That code is wrong, expired or already used | Create a new chat-only code. |
| Too many wrong codes from this network | Wait the time shown; ten wrong codes lock an address out for ten minutes. |
| Your server does not accept this address | Add the name to `TRUSTED_HOSTS` on the server. |
| That address answered, but it does not look like an Suparagent server | Check the address and any proxy in front of it. |
| Could not reach the server | Check the connection and that the HTTPS certificate is trusted by the phone. |
| Plain http:// works only for addresses on your own network | Use the server's HTTPS address, or an address such as 192.168.1.5 on your own network. |
| That code gives full access | Create a code with Access set to **Chat only**, **Chat and files** or **Chat, files and agents**. |
| This phone was not paired to manage agents | Create a code with Access set to **Chat, files and agents** and pair again. |
| This phone was paired without file access | Create a code with Access set to **Chat and files** and pair again. |
| Your server has agents turned off | Set `LOCAL_EXECUTION_ENABLED=true` on the server. |
| Your server signed this phone out | The phone was revoked or signed out; pair it again. |

## Run it from source

The app is in `mobile/` (Expo and React Native, TypeScript). You need Node.js 22.

```sh
cd mobile
npm ci
npx expo start        # then open it in Expo Go or an emulator
```

Expo Go runs the app without building it. A custom link such as
`suparagent://pair…` opening the app needs a development build, not Expo Go. An
Android emulator reaches the computer running the server at `10.0.2.2`; add that
name to `TRUSTED_HOSTS` for a local test. Building or running the iOS app needs
macOS.

A real phone needs the backend to listen on your network (`--host 0.0.0.0`, not
the default `127.0.0.1`) and its address, such as `192.168.1.10`, in
`TRUSTED_HOSTS`. In the split development setup (web page on port 3000, API on
port 8000) the pairing QR for the app names the API, not the page. Open the web
page by your computer's address (`http://192.168.1.10:3000`) rather than
`localhost`, so the QR holds an address the phone can reach.

Checks, the same as CI runs for `mobile/`:

```sh
cd mobile && npm run lint && npm run typecheck && npm test && npm run check:bundle
```

`check:bundle` exports the iOS and Android JavaScript bundles without a device or
Xcode. A standalone Android build (not Expo Go) failed on one Windows machine
on file name length limits in the native build; enable Windows long paths, build
from a short folder path, or build on EAS, WSL, Linux or macOS. See `mobile/AGENTS.md` for how the code is laid out.

## What has been checked

| Checked | How |
|---|---|
| Pairing, conversations, chat, approvals | Automated: Jest tests, lint, typecheck and a bundle export for both platforms, on Windows. The app's networking code was also run against a local backend (pairing, the live stream, a dropped connection resuming without a gap or repeat, approvals answered, errors explained). |
| The app on a screen | An Android emulator in Expo Go, against a local backend: manual chat-only pairing, staying paired after a restart, creating and listing conversations, sending a message and getting the answer, reopening history, Settings, sign-out revoking the server session, Allow and Deny on approvals that were created directly in the database, and, with a real Claude turn, a Write tool call that waited for Allow and then created the file, and Stop on a running answer (the app showed "Stopped" and the server recorded it as cancelled). |
| Markdown, attachments, dark theme, agent picker, rooms | Automated: Jest tests (including a 4.5:1 contrast check of every text and background pair in both looks), lint, typecheck and a bundle export. The app's networking code was run against a local backend: uploading a text file, a PNG, names with accents and quotes, an oversized file and an unsupported type, and reading an image back with the token; listing agents and starting a conversation from one; and, for rooms, the live stream of a room, posting, marking read, a pending request found on the right agent's thread and answered, and a chat-only device being refused when it tries to create a room. No agent was run for any of it. |
| Tables and search | Automated: Jest tests, lint, typecheck and a bundle export; the server's paged search with its own tests on SQLite. On an Android emulator in Expo Go against a throwaway backend with seeded data (no agent run): a seven-column table with long cells scrolls sideways to every column, wraps, keeps right alignment and inline code, and shows the text after it, also at 1.5x system font size; search for a word in 91 hits loaded five pages (offsets 0 to 80, each once), marked the matches, closed the keyboard on drag, and a result in the middle of a 14-turn conversation opened at that message. Not checked: a standalone build, a physical phone, iOS, a server with thousands of conversations. In that same Expo Go session the message box was still hidden under the full Gboard keyboard (see the keyboard note below). |
| QR scanning and HTTPS | The Android emulator in Expo Go: scanning the QR code from the web app filled in the server and code and waited for Connect; pairing worked over HTTPS with a valid certificate, and a server with an untrusted certificate was refused. |
| Agents, rooms and plain HTTP on the local network | Automated: Jest tests, lint, typecheck and a bundle export, and backend tests for the `manage` scope and its field guards. On an Android emulator in Expo Go against a throwaway backend (no agent run): pairing with `http://10.0.2.2:8000` (the "Not encrypted" note showed), a "Chat, files and agents" phone seeing Settings → Agents, creating an agent that asks first, duplicating it, archiving the copy and showing archived ones, editing a name and a title, and the discard prompt; creating a room with two agents, holding a member, editing the instructions and removing a member (the server confirmed each), the discard prompt on room settings, and deleting a room by typing its name. Over real HTTP with a `manage` token the server refused a workspace folder, Accept edits and the lead role, refused deleting an agent and importing, and accepted a Plan only agent. |
| Cards, team changes, Continue and the Inter typeface (0.5.0) | Automated only: Jest tests, lint, typecheck and a bundle export. Event fields were taken from the web app's readers; not run against a server, device or emulator. |
| CI | The `mobile` job (install, lint, typecheck, tests, bundle export) passed on GitHub Actions on Linux. |

Partly checked: the Android keyboard. A Galaxy S23 Ultra report showed the
composer hidden and long messages cut off with the keyboard open. The keyboard
wrapper now measures its position below the navigation header, and conversation
and room lists explicitly shrink and follow the latest message on viewport
resize when the reader was already at the bottom. Approval details scroll in a
card capped at 45% of the available height, with Allow and Deny outside the
scrolling body. These changes still need verification in a rebuilt release APK
on the phone: open the Samsung keyboard, scroll a long response to its end,
type and send a multiline message, expand a long approval input and scroll it,
then repeat in a room and with the keyboard closed.

Sharing into the app and app lock are checked by automated tests and a bundle export
only. Neither has been tried in a development or release build, on a device or emulator.

Not checked: the Markdown, attachments and dark theme screens on a device or
emulator (only by tests and against the server, as above); photos and files on iOS;
a room with agents actually running in it; agent templates (not on the phone);
iOS, including whether it lets `http://` to an IP address through; a physical
phone; a custom link opening the app; a release build (the HTTPS and local-network
HTTP behavior, and whether the keyboard hides Save and Create there as it does in
Expo Go); the web pairing QR code on an `http://` page; very long conversations.
