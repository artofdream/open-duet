# Suparagent Chrome Extension Privacy Policy

**Last updated: December 10, 2026**

The Suparagent Side Panel extension connects Chrome to the Suparagent server you choose. Tab sharing is off by default. This policy describes the extension; the selected server operator's own privacy policy also applies to data sent to that server.

## Data the extension handles

- **Pairing and account data:** The pairing code is sent to the server you entered to exchange it for a device token. The token and server URL are stored in Chrome's local extension storage and are sent to that server to authenticate requests. The extension does not send them to Suparagent's hosted service unless that is the server you selected.
- **Tab presence:** When you turn on Share tabs, the extension sends the selected server the IDs, titles, active state, and HTTP(S) URLs of open tabs. Query strings, fragments, and embedded URL credentials are removed. Tab presence is sent only while sharing is on; turning it off clears the reported presence.
- **Page content and browser actions:** During an interactive agent browser task, the extension can read a bounded page snapshot, capture a requested screenshot, or perform a requested browser action in Chrome. These operations are limited by site approvals shown in the extension. An origin you previously allowed can be used without asking again until you remove that saved allowance. Password, payment, download, and sign-in actions require explicit approval.
- **Chat data:** Messages and results are sent between the side panel, your selected server, and the agent engine configured for the relevant agent. The extension does not send chat data to an analytics or advertising service.
- **Extension settings:** Sharing state, the server URL, device token, device label, and saved site approvals are kept in Chrome local storage. Sign out removes the stored token and sharing state; you can also revoke the device from the server.

## How data is used and shared

Data is used to pair the extension with your chosen server, show your open tabs to your agents when sharing is enabled, and complete browser tasks you initiate. Data is shared with the selected Suparagent server and, when an agent run uses an engine, the engine/provider configured for that agent. Those services are operated by you or their respective providers and may have their own privacy terms. The extension developer does not receive the data through a separate telemetry service.

The extension does not sell user data, use it for advertising, or use it for creditworthiness or lending decisions. It does not retain browsing data independently of Chrome local storage and the selected server's normal operation. Data transmitted to a self-hosted or hosted server is subject to that server operator's storage, retention, and access controls.

## User controls and security

You choose the server during pairing, grant Chrome access to that server, and enable or disable tab sharing. You can deny or revoke per-site approvals, sign out, or revoke the device from server settings. Requests are sent over the server URL's selected HTTP or HTTPS scheme; use HTTPS for servers reachable outside your local machine or trusted private network. The extension uses Chrome's local extension storage for its device token.

## Chrome Web Store Limited Use

The extension's use of information received from Chrome APIs is limited to the user-facing functionality described here and in its Chrome Web Store listing, consistent with the Chrome Web Store User Data Policy, including the Limited Use requirements.

## Contact

For privacy questions, use the contact information listed on the Suparagent project page: <https://github.com/Anil-matcha/suparagent>.
