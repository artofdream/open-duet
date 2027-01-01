# Browser panel checks

The source desktop app starts Chrome without a separate window. Electron displays the active tab through a screenshot stream. Each agent has a separate profile. The panel does not attach to everyday Chrome profiles.

| Area | Verification |
| --- | --- |
| Start, address bar and new tab | Opened the signed-in Windows desktop app and loaded Example Domain in a second tab. Confirmed the workspace Chrome process had no separate window. |
| Fullscreen and maximize | Entered and exited fullscreen, expanded the panel and restored it in Electron. Unit tests cover rejecting fullscreen from other windows, origins and subframes. |
| History, reload, search and tab controls | Unit tests cover address resolution, navigation state, reload and tab commands. The live Chrome test opens a tab and follows it. Back, forward and close were not exercised in the signed-in UI. |
| View size and zoom | The live relay test requests Fill panel, Full HD, desktop, tablet, phone, zoom in, zoom out and reset. It switches tabs and reconnects. |
| Page input and files | The live relay test clicks a field, sends text and a key, handles an alert, attaches a disposable file and verifies downloaded bytes. Unit tests cover pointer mapping, wheel and key messages. |
| Take over and hand back | Tests cover watch-only restrictions, control leases, first-frame loss and recovery. The signed-in Electron session reached user control. |
| Agent access | Session sharing is off by default and has no control in the panel yet; only the profile API turns it on. Enabling it gives the agent access to every tab and signed-in site in this session. A live test used a temporary profile, opened a tab through the broker and revoked access. No model prompt was sent. Browser tools and normal approvals are still required. |
| Profiles | Switching or restarting ends sharing. A regression test verifies that clearing the temporary profile leaves persistent data intact. The user's profile was not reset. |
| Reconnect, restart and wake | The live test connects twice. The UI has bounded retries and manual recovery. Restart and wake were not exercised on a signed-in session. |
| Picture-in-picture, text and secret dialogs | Reviewed the menu and input paths. The relay tests text insertion. Native picture-in-picture and password entry were not verified end to end. |

## Remaining differences

- The canvas does not provide native passkey prompts, extensions, the operating system context menu, clipboard copy and cut or native browser permission prompts. Some sites may reject new sign-ins in headless Chrome.
- Profiles offer persistent and temporary modes. There is no named profile library, external login import, shared password vault or page annotation layer.
- The source app supports the agent broker. The frozen desktop build still disables the local browser tool server. No packaged release was tested.
- Meeting runtime tests passed. A fresh Google login, microphone access and a live meeting were not tested after changing the launcher. The transcription notice requirement is unchanged.

## Repeatable checks

In the backend directory, use SQLite, the repository's throwaway test key and `TEST_BROWSER_PANEL=1`. Run `tests/computers/test_panel_session.py`, `tests/computers/test_local_browser_viewer.py`, `tests/routers/test_browser_start.py` and `tests/services/test_meeting_runtime.py` with pytest. The live checks need Chrome or Chromium and use disposable profiles.

Run `node --experimental-strip-types --test lib/browser-view.test.mjs` in the frontend directory and `node --test test/origin.test.js` in the desktop directory. The optional desktop test uses `npm run e2e:ui -- browser-panel` with `TEST_BROWSER_PANEL=1` and `SUPARAGENT_E2E_PROFILE` pointing to a dedicated signed-in dev profile. Use a test account with no personal sites or active tasks. The fresh Electron fixture stopped at account sign-in during this check.
