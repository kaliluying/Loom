# ADR 0353: Native Computer Use capability and Swift Helper daemon

- Status: Accepted
- Date: 2026-12-30

## Context

Loom previously listed Computer Use as an unported XL capability (see
`docs/upstream-portability-matrix.md`) and excluded unbounded desktop takeover
from product scope. Enabling controlled macOS native automation requires
keeping the Electron renderer free of OS input privileges, preventing runaway
focus stealing or accidental automation of sensitive security/credential UIs,
and avoiding a second storage path for screenshots.

## Decision

Loom implements controlled, macOS-native Computer Use across three boundaries:

1. **Dedicated signed Swift Helper daemon (`com.loom.computer-use`)**:
   - Dev bundle: `native/computer-use/Loom Computer Use.app/Contents/MacOS/LoomComputerUse`.
   - Packaged Electron resource: `<resourcesPath>/Loom Computer Use.app/Contents/MacOS/LoomComputerUse`.
   - Communicates exclusively with Local Host (`@loom/node-host`) over a
     private (`0600`) Unix Domain Socket using newline-delimited JSON-Lines.
   - Socket path derives from the resolved helper binary hash:
     `<hostDataDir>/computer-use-<sha1(resolvedBinaryPath).slice(0,8)>.sock`
     so different versions or test binaries never collide.
   - Overridable via `LOOM_COMPUTER_USE_HELPER` and `LOOM_COMPUTER_USE_SOCKET`
     for isolated contract testing.
   - Background-first: `launch_app` passes `activates: false` and never
     foregrounds running apps to avoid stealing user focus.
   - Graceful teardown: Local Host registers a close hook that sends
     `shutdown` and cleans up the child process.

2. **Three-tier Capability Classes and Host-enforced `ForbiddenTargets`**:
   - `computer.observe` (`ComputerPermissions`, `ComputerListApps`,
     `ComputerAppState`): read-only observation, parallelizable.
   - `computer.act` (`ComputerLaunchApp`, `ComputerClick`,
     `ComputerSecondaryClick`, `ComputerTypeText`, `ComputerPressKey`,
     `ComputerSetValue`, `ComputerScroll`, `ComputerDrag`): sequential mutating
     actions, gated by per-`bundleId` `capability_grants` and approval policy.
   - `computer.system` (`ComputerGrant`): requests macOS TCC permission prompts;
     NEVER auto-allowed even in `auto` permission mode.
   - Double-enforced hard blocklist (`FORBIDDEN_COMPUTER_USE_BUNDLES`,
     case-insensitive exact match) covers Privacy/Settings/TCC, Login/Auth,
     Password Managers, and OS Chrome/Screensaver. Models can never bypass it.
   - Every denied target writes `audit.computer.denied`; every admitted action
     writes `audit.computer.action`.

3. **Single screenshot truth via Host-managed `Artifact`**:
   - Screenshots returned by the Helper (base64-encoded JPEG/PNG) are decoded
     and persisted directly into Local Host's immutable `Artifact` store
     (ADR 0343). Tools return `artifactId` alongside compact metadata and
     bounded multimodal reference fields, never duplicating raw screenshot blobs
     across parallel caches or transcripts.

4. **Non-macOS and missing-helper safety**:
   - On non-macOS platforms or when the helper binary is missing, Local Host
     returns structured `unsupported_platform` or `helper_unavailable` errors
     without crashing or blocking startup.

## Consequences

- macOS users gain controlled, auditable native app automation with explicit
  per-app grants and live activity/abort controls.
- Sensitive system prompts, login windows, and password managers remain
  hard-blocked at both the Host and Helper boundaries.
- Screenshot lifecycle stays unified under Host `Artifact` ownership and
  existing lease/cleanup guarantees.
- Linux and Windows builds remain unaffected; Computer Use reports
  `supported: false` outside macOS.
