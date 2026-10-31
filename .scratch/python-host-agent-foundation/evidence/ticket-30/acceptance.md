# Ticket 30 Acceptance — macOS Package Without Developer Python

## Overview & Build Choice

This acceptance demonstrates launching a packaged isolated Python-backed desktop and completing the permissioned Read Turn without relying on a system or developer Python installation.

- **Packaging Tooling**: `scripts/bundle-python-host-mac.mjs` reproducible bundle generator using locked `uv.lock` dependencies and indygreg python-build-standalone runtime.
- **Resource Packaging**: Configured in `apps/desktop/package.json` under `build.mac.extraResources` (`from: "../../apps/python-host/dist-bundle-mac"`, `to: "python-host"`).
- **Protocol Distribution**: `packages/host-protocol/proto` bundled to `Resources/host-protocol`.
- **Packaging Script**: `pnpm run bundle:python-host:mac` wired into `apps/desktop` `dist:mac`.

## Executed Checks

| Check | Result | Evidence |
| :--- | :--- | :--- |
| `node scripts/bundle-python-host-mac.mjs` | PASS, self-check verified | `apps/python-host/dist-bundle-mac` generated |
| `node --test apps/desktop/test/python-host-packaged-macos.test.mjs` | PASS | Clean-environment verification |
| `pnpm --filter @pi-desktop/desktop typecheck` | PASS (0 errors) | Typecheck green |
| `apps/python-host/.venv/bin/pytest apps/python-host/tests` | PASS (241 passed) | Python test suite green |

## Clean Environment Verification Details

1. **Stripped Environment**:
   - `PATH` restricted to `/usr/bin:/bin` (no `/opt/homebrew`, no developer virtualenvs).
   - `PYTHONHOME`, `PYTHONPATH`, `VIRTUAL_ENV` completely unset.
   - `process.resourcesPath` mapped to simulated packaged bundle `Contents/Resources`.
2. **Resource Independence**:
   - Python Host root located in `Contents/Resources/python-host`.
   - Protocol proto located in `Contents/Resources/host-protocol`.
   - Bundled Python runtime located in `Contents/Resources/python-host/.venv/bin/python`.
3. **Execution Lifecycle**:
   - Handshake with `principal: "electron-main"`, `clientVersion: "0.21.0"`.
   - Session creation with normalized workspace root.
   - Capability grant: `workspace.read`.
   - Permissioned Read Turn execution reading `sample.txt`.
   - Commit turn result with user, tool, and assistant messages.
   - Turn cancellation handling (`cancellationRequested: true`).
   - Process disposal and subsequent restart against persisted sqlite database, recovering full session detail and message history.
   - Clean shutdown with zero orphan processes.
