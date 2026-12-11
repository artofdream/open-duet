# Native desktop (Windows, macOS & Linux)

The desktop app can give a named Antigravity (Gemini), Claude, or Codex agent access to launch external
applications and interact with real app windows on this computer. It is off by
default. In the agent's Workspace (`Screen` → **Where it works** → **This computer**)
panel, choose **Enable for this agent…**, confirm the native dialog, and on macOS
grant Accessibility and Screen Recording to Suparagent in System Settings. Retry
after changing permissions. Docker computers remain the isolated default.

An enabled agent uses native tools for new turns, even if it also has a Docker
computer configured. An unavailable native provider fails the turn. Disable it
explicitly to use the configured Docker computer again. Other engines fail
before starting; there is no host shell or file tool in this provider.

Native tools launch apps (`launch_app` with sanitized `name`, `bundle_id`/`aumid`,
and public `http(s)` `urls`: addresses on this computer, a private network or a metadata address are refused, like the browser), list apps and windows, bring windows to focus, capture
desktop/window state and accessibility trees, and click, double-click, right-click,
drag, type, press keys/hotkeys, or scroll. Prefer the element tokens from a fresh
window snapshot. Launching apps and every input require explicit approval,
including in Accept edits; Plan refuses input. Read observations are recorded
as automatic approvals. A fresh desktop or window observation is required
before every pointer/keyboard input, and stale semantic tokens are rejected by the driver.

## Build resources

Setup (`npm run setup`) and packaging (`npm run package`) stage the verified
driver/SDK bundle into `desktop/native-control/`, outside ASAR, using
`node scripts/prepare-native.js` (`win32-x64`, `darwin-arm64`, `darwin-x64`, and
`linux-x64` X11). Its `manifest.json` covers every file; matching manifest digests
are pinned per platform in `desktop/src/native-control-pin.json`. Startup rejects
missing, altered, extra, or symlinked files.

The "This computer" live screen preview in the Workspace panel follows the same consent:
it only works after native control has been enabled for an agent in the confirmation dialog.

### The driver pin

`npm run package` verifies the staged bundle against the committed pin and **fails** on a missing
entry, a version that differs from `RELEASES`, or a different manifest digest; it never rewrites the pin.
`npm run setup` stages with `--update-pin`, which rewrites `native-control-pin.json` for the local platform
and says so; review that diff and do not commit a pin you generated on an untrusted machine. Update the
committed pin deliberately with `npm run prepare:native -- --update-pin` on a trusted machine.

Linux has no committed pin yet, so native control is reported unsupported there until one is added.
