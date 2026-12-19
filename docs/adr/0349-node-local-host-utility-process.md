# ADR 0349: Node.js Local Host in a dedicated Electron utilityProcess

- Status: Superseded for runtime selection by ADR 0351 (historical introduction of Node Local Host)
- Date: 2026-12-16

> Superseded by [ADR 0351](0351-retire-python-host.md) for current Host
> selection, packaging, and fallback policy. This record preserves the original
> staged introduction decision and its historical rationale.

## Context

[ADR 0347](0347-retire-rust-host.md) standardized privileged Local Host
ownership on Python (`apps/python-host`), leaving Electron Main as a thin
orchestrator ([ADR 0341](0341-host-and-agent-runtime-responsibility-boundary.md))
and the Node Pi Agent Runtime in its own sidecar process. Shipping and
maintaining a standalone Python distribution alongside Chromium/Electron and
Node.js adds ~190 MiB of installer payload, a separate toolchain/packaging
pipeline, and dual-runtime native dependency risk.

Electron 43 (`Node 24`) embeds built-in `node:sqlite` (`DatabaseSync` on
SQLite 3.53+), and `@grpc/grpc-js` / `@grpc/proto-loader` are already shipped in
the desktop workspace. Any replacement Local Host must preserve existing user
data in place, keep privileged state out of Electron Main and the Agent Runtime,
and run side-by-side in opt-in isolation before replacing Python as the
default.

## Decision

Introduce a TypeScript/Node.js Local Host implementation (`apps/node-host`,
package `@loom/node-host`) supervised by Electron Main inside a dedicated
Electron `utilityProcess` (`NodeHostProcess` launching bundled
`node-host-process.js`), while retaining `PythonHostProcess` as the production
default until parity, profile compatibility, and rollback gates complete:

1. **Preserve control plane & storage boundaries (ADRs 0338, 0341, 0342, 0343, 0345):**
   - Electron Main remains the sole Trusted Host Client communicating over
     authenticated Protobuf/gRPC v1 (`packages/host-protocol/proto/agent_host/v1/host.proto`)
     bound to a private `0600` Unix domain socket inside an owner-only `0700`
     directory, with zero network listeners and no direct Renderer or Agent
     Runtime SQLite access.
   - Bootstrap credentials are delivered privately over Electron
     `utilityProcess` `postMessage`/`parentPort` (never in process `argv` or
     environment variables), with stdin fallback only for headless test
     launchers.
   - Only one Local Host implementation is selected at Main startup via
     `resolveLocalHostKind` (defaulting to `"python"`, opt-in `"node"` via
     `LOOM_HOST_LAUNCHER=node`); no per-RPC routing, shadow writes, or live
     cross-host handoff is permitted.
2. **Preserve in-place data & locks (ADR 0348):**
   - Reuse `python-host/host.sqlite` and SQLite schema `v21` (`PRAGMA user_version = 21`)
     without schema bumps, path renames, or retired Rust data import.
   - Enforce `O_NOFOLLOW` non-blocking advisory lockfiles (`<socket>.lock` and
     `<db>.lock`), non-symlink private endpoints, stale-socket probing, and
     incompatible-database preservation compatible with Python's `fcntl.flock`.
3. **Alternatives considered and rejected:**
   - *Keep Python Host permanently:* avoids migration effort, but keeps the
     extra Python bundle and packaging surface indefinitely.
   - *Embed SQLite and privileged tools into Electron Main or Agent Runtime:*
     violates ADR 0338 / ADR 0341 isolation by mixing UI orchestration or
     model-driven execution with privileged database and filesystem state.
4. **Cutover and rollback policy:**
   - Python Host stays the default in production until full parity and release
     gates pass; if rollback is needed before Python retirement, select the
     Python Local Host cleanly without discarding SQLite v21 state.

## Consequences

- `apps/node-host` (`@loom/node-host`) owns Node-side Local Host persistence,
  locking, and `HostControl` gRPC v1 serving, tested against the shared
  parameterized contract harness alongside Python Host.
- Electron Main routes through the shared `LocalHostProcess` port implemented
  by both `PythonHostProcess` (default) and `NodeHostProcess` (opt-in).
- Existing tests and production builds remain unchanged until the later default
  switch and Python retirement stages.

These consequences describe the implementation checkpoint at the date of this
record. ADR 0351 supersedes its staged default, parity, and fallback policy.
