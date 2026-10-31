# Ticket 36 Acceptance — Make Python the Default Host on Accepted Linux Releases

## Overview

This acceptance proves promoting the Python Host to the default runtime backend for normal desktop launches on Linux (`linux`), without requiring opt-in flags or environment variables, while retaining safe opt-out mechanisms and data protection contracts.

- **Platform Selection Logic**: `apps/desktop/electron/main/host-selection.ts` implements `isPythonHostEnabled()` which defaults to `true` on Linux (`linux`) and macOS (`darwin`), while retaining opt-in on Windows until its cutover.
- **Explicit Opt-Out**: Supports `PI_DESKTOP_PYTHON_HOST_OPT_OUT=1`, `PI_PYTHON_HOST_OPT_OUT=1`, or `--disable-python-host` command-line flag for emergency diagnostics.
- **IPC Delegation**: Default Linux desktop startup wires Session, Agent, Plan, and Scheduled IPC directly to `PythonReadTurn`.
- **Data Protection**: Preserves strict migration fences: if migrated Python Host data exists or Python initialization fails, the desktop refuses to auto-fallback to Rust writing an incompatible database.
- **Linux System Security**: Runtime directory permissions `0o700` and glibc 2.35 floor checks are preserved.

## Executed Checks

| Check | Result | Evidence |
| :--- | :--- | :--- |
| `node --test apps/desktop/test/python-host-default-linux.test.mjs` | PASS (3/3) | Default selection, IPC delegation, clean shutdown |
| `node --test apps/desktop/test/python-host-packaged-linux.test.mjs` | PASS (2/2) | Clean-package execution without ambient Python & glibc check |
| `node --test apps/desktop/test/python-host-normal-desktop-opt-in.test.mjs` | PASS (4/4) | IPC delegation parity and backward compatibility |
| `pnpm --filter @pi-desktop/desktop typecheck` | PASS (0 errors) | Typecheck green |

## Cutover Verification Details

1. **Linux Default Promotion**:
   - On `process.platform === "linux"`, `isPythonHostEnabled()` resolves to `true` with zero environment configuration.
   - Windows (`win32`) remains opt-in until Ticket 37.
2. **Safe Opt-Out & Downgrade Contract**:
   - Users or diagnostic tools can pass `--disable-python-host` or `PI_DESKTOP_PYTHON_HOST_OPT_OUT=1`.
   - Rust host never silently overwrites or writes incompatible schemas to a migrated Python store.
3. **Clean Teardown**:
   - Verified clean shutdown with `PythonReadTurn` and `PythonHostProcess` disposal on `app.before-quit` with zero orphan processes.
