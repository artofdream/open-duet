# Chrome Web Store submission kit

This file is a local draft. Confirm all claims against the release build and replace the reviewer notes with a working test environment before submitting. Do not claim a live listing until Google approves and publishes it.

## Listing text

**Name:** Suparagent Side Panel

**Short description:** Chat with your Suparagent agents in Chrome and optionally share tabs for approved browser tasks.

**Category:** Productivity

**Single purpose:** This extension connects Chrome to a Suparagent server so a person can chat with agents and optionally let them perform approved browser tasks in selected tabs.

**Detailed description:**

Chat with your Suparagent agents from Chrome's side panel. Connect to a Suparagent server you control or choose, then use the side panel to continue conversations while you browse.

Tab sharing is off by default. When enabled, the extension sends open HTTP and HTTPS tab titles and sanitized URLs to your chosen server so an agent can work with the right page. Query strings, fragments, and embedded credentials are removed. Page snapshots, screenshots, and browser actions are limited to interactive agent browser tasks and protected by site approvals. Password, payment, download, and sign-in actions always require your approval. You can turn sharing off, remove saved site approvals, or revoke the connected device at any time.

This extension requires access to a Suparagent server and an agent engine configured for that server. It does not provide an AI model or model subscription.

## Privacy fields draft

Use [the extension privacy policy draft](../docs/CHROME_EXTENSION_PRIVACY.md) as the policy text. A publicly accessible HTTPS URL must be available before submission; this local Markdown file alone is not a valid dashboard URL.

The extension handles authentication information (server device token), web browsing activity (tab URLs and titles when sharing is enabled), website content (bounded snapshots or requested screenshots during browser tasks), and user-provided content (chat messages and task requests). State that data is used to provide the extension's core functionality, and certify only statements that match the deployed policy and server behavior.

## Permission justifications

| Permission | Draft justification |
| --- | --- |
| `sidePanel` | Display the extension chat and browser sharing controls in Chrome's side panel. |
| `storage` | Store the selected server URL, pairing token, sharing preference, and site approvals locally in Chrome. |
| `tabs` | Read tab IDs, titles, and URLs for presence only when the person enables sharing, and select tabs for person-requested browser tasks. |
| `tabGroups` | Group tabs opened by an agent browser task so the person can identify them. |
| `debugger` | Use Chrome DevTools Protocol on a tab for a requested snapshot, screenshot, or browser action after the extension's site approval checks. Chrome displays its debugging indicator while attached; the extension detaches after inactivity. |
| `notifications` | Notify the person when an agent needs approval while the side panel is closed. |
| `downloads` | Cancel a download initiated during an agent command if it was not explicitly approved. |
| Optional HTTP/HTTPS host access | Request access only to the server URL the person entered so pairing, chat, and browser-task messages can reach that server. |

The unused `alarms` permission was removed from the manifest. Recheck generated permissions before upload.

## Required listing assets

- Store icon: `store-assets/icon-128.png` (128×128 PNG).
- At least one screenshot: capture the actual release extension at 1280×800 and place it under `store-assets/screenshots/`. Screenshots are required by the current Chrome Web Store listing flow; no mock screenshot is included.
- Optional promotional images and video can be added later.

## Reviewer access notes

The extension pairs to a Suparagent server chosen by the user. Before submission, provide a working HTTPS reviewer server, a reviewer-ready account/pairing path, and clear instructions to enable sharing and try a browser task. Do not put a private production pairing code or personal account token in this file or in the public listing.

## Local upload package

After the final source/build review, upload `release/suparagent-side-panel-0.1.0.zip`. The ZIP must contain `manifest.json` at its root. Rebuild it after any source or manifest edit.
