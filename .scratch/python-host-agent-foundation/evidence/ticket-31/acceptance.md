# Ticket 31 Acceptance — Linux Package With Private Local Host State

## Overview & Build Choice

This acceptance demonstrates launching a packaged isolated Python-backed desktop on Linux and completing the permissioned Read Turn without relying on ambient system Python packages or development checkouts.

- **Packaging Tooling**: `scripts/bundle-python-host-linux.mjs` reproducible bundle generator using locked dependencies, dereferenced isolated runtime, and glibc 2.35 baseline metadata.
- **Resource Packaging**: Configured in `apps/desktop/package.json` under `build.linux.extraResources` (`from: "../../apps/python-host/dist-bundle-linux"`, `to: "python-host"`).
- **Protocol Distribution**: `packages/host-protocol/proto` bundled to `resources/host-protocol`.
- **Packaging Script**: `pnpm run bundle:python-host:linux` wired into `apps/desktop` `dist:linux`.

## Executed Checks

| Check | Result | Evidence |
| :--- | :--- | :--- |
| `node scripts/bundle-python-host-linux.mjs` | PASS, self-check verified | `apps/python-host/dist-bundle-linux` generated |
| `node --test apps/desktop/test/python-host-packaged-linux.test.mjs` | PASS (2/2) | Clean-environment and glibc-floor verification |
| `pnpm --filter @pi-desktop/desktop typecheck` | PASS (0 errors) | Typecheck green |
| `apps/python-host/.venv/bin/pytest apps/python-host/tests` | PASS (241 passed) | Python test suite green |

## Security & Clean Environment Verification Details

1. **Unix Socket Privacy**:
   - Python Host runtime directory created with explicit `0o700` mode (`rwx------`).
   - Socket file `host.sock` and SQLite state isolated from multi-user visibility on shared Linux systems.
2. **Stripped Environment**:
   - `PATH` restricted to `/usr/bin:/bin` (no developer virtualenvs).
   - `PYTHONHOME`, `PYTHONPATH`, `VIRTUAL_ENV` completely unset.
   - `process.resourcesPath` mapped to simulated packaged bundle `resources`.
3. **Execution Lifecycle**:
   - Handshake with `principal: "electron-main"`, `clientVersion: "0.21.0"`.
   - Session creation with normalized workspace root.
   - Capability grant: `workspace.read`.
   - Permissioned Read Turn execution reading `sample.txt`.
   - Commit turn result with user, tool, and assistant messages.
   - Turn cancellation handling (`cancellationRequested: true`).
   - Process disposal and subsequent restart against persisted sqlite database, recovering full session detail and message history.
   - Clean shutdown with zero orphan processes.
4. **Linux glibc Floor Enforcement**:
   - Runtime glibc floor verified against 2.35 (`Ubuntu 22.04, Debian 12, Fedora 36+`).
   - Missing prerequisites or sub-floor glibc fail cleanly with `GlibcUnsupportedError` (`GLIBC_UNSUPPORTED`) rather than failing open or weakening permissions.
