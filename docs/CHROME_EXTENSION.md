# Use Your Own Chrome (Chrome Extension)

The **Suparagent Side Panel** extension (`extension/`) lets you chat with your agents from any browser tab and optionally share signed-in tabs with agents during interactive chats.

## Privacy & Controls

- **Tab sharing starts OFF.** After pairing, no tabs are shared until you turn on **Share tabs** in the side panel or settings.
- **Query strings, fragments, and credentials are stripped.** When reporting open `http(s)` tabs (`presence`), the extension strips `?query`, `#fragment`, and embedded credentials before sending them to the server.
- **Explicit approvals in Chrome:**
  - Every new website origin asks once (`Allow once`, `Always for origin`, or `Deny`).
  - Typing into **password fields**, **payment/card fields**, **downloads**, and **OAuth sign-in pages** always asks explicitly and never offers "Always allow".
  - You can revoke saved permanent origins at any time in the extension's **Settings** tab.
- **Only interactive personal chats:** `chrome_*` tools are never offered in rooms, routines, webhooks, workflows, or draft-only runs.
- **Browser indicator:** Chrome displays an "is being debugged" banner while attached; the extension automatically detaches after 30 seconds of idle time.

## Setup

1. Configure `CHROME_EXTENSION_IDS` on the backend server with your Chrome extension's 32-character ID.
2. In Suparagent Web UI, go to **Settings → Devices**, choose **Chrome extension (side-panel chat and shared tabs)**, and create a pairing code.
3. Open the Chrome extension side panel, enter your server URL and pairing code, and pair.
   On the first pairing, Chrome asks the extension for access to the server host you entered. This access is required for pairing and later chat connections; the extension requests it only when you submit the pairing form.

## Stopping Sharing or Signing Out

- Uncheck **Share tabs** in the side panel to immediately empty server-side presence and detach active sessions.
- Click **Sign out & revoke device** in extension Settings (or **Revoke** in Suparagent Web UI **Settings → Devices**) to permanently disconnect the extension within seconds.
