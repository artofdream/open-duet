# Desktop release qualification — v0.8.11

Published 2026-12-04 as a GitHub prerelease: [v0.8.11](https://github.com/Anil-matcha/suparagent/releases/tag/v0.8.11).

The release tag points to source commit `ecfe85cd064058a43d3eae9d78f41b229301f76e`.
That commit only updates the desktop version and changelog; the product source
is commit `8e78283a24157f8914f10869b4c9b02da7fc20ff`. The phone app remains
source-only and is not included in this desktop release.

## Automated checks

The product source commit's [CI run](https://github.com/Anil-matcha/suparagent/actions/runs/47269141944)
passed:

- Backend SQLite and PostgreSQL suites: all four shards passed on each database.
- Backend process smoke and server pages/API smoke: passed.
- Frontend lint and production build: passed.
- Desktop Node tests: passed.
- Mobile lint, typecheck, tests and JS bundle export: passed.
- Linux sandbox enforcement: passed.
- Isolated Chromium CDP acceptance: skipped by the changed-path filter; not run.

The release metadata commit's [CI run](https://github.com/Anil-matcha/suparagent/actions/runs/47275995409)
passed the desktop Node tests; other test areas were skipped because that commit
only changed release metadata. The tagged commit's [release workflow](https://github.com/Anil-matcha/suparagent/actions/runs/47277755754)
passed its CI gate, both platform package jobs, and publication.

## Published artifacts

The macOS build used the `macos-15` runner, was signed and notarized, and targets
ARM64. The Windows build used `windows-latest` and targets x64. GitHub reports
these SHA-256 digests for the published assets:

| Platform | Artifact | Size | SHA-256 |
|---|---|---:|---|
| macOS ARM64 | `Suparagent-0.8.11-arm64.dmg` | 340,668,131 bytes | `01e42a970aa0c03234ac046560acf524c7c2be6f67d7132091fb385bfcb3749f` |
| macOS ARM64 | `Suparagent-0.8.11-arm64.zip` | 340,822,946 bytes | `11a9f3195bf19698c63b2f2583e5713c2725035b3078f1be5af01313954c4a7a` |
| macOS ARM64 | `latest-mac.yml` | 510 bytes | `d341bbd5ec14074aa1e365fcca47c5ac9914bfbb486bafad886a90214443bc51` |
| Windows x64 | `Suparagent-Setup-0.8.11.exe` | 301,472,284 bytes | `722fb66a39c9854833d35e912cabb171d2e5b3ee5c9bce4bb29c2293590112d0` |
| Windows x64 | `Suparagent-Setup-0.8.11.exe.blockmap` | 291,683 bytes | `bbde715a959f110c160ca9edeaafbc5bf6ebfb344ed04795dab6ad0cc90b27f7` |
| Windows x64 | `latest.yml` | 352 bytes | `af3876c9d63fe888a1419dd0af2ebadc4826cf1b5f6cd18167f1c89bba1c087d` |

## Not run

No manual installation or packaged-app exercise was performed. Installing into
a fresh profile, checking chat/approvals/Stop/resume, and upgrading a populated
profile remain open. The CI and package results do not qualify live providers
or close other open rows in the [capability matrix](../CAPABILITIES.md).
