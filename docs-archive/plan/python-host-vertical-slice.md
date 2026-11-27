# Python Host vertical slice

> Historical plan. The migration described here completed; supported
> macOS/Linux desktop builds now use Python Host only. Rust Host startup, data
> import, and migration compatibility were retired by ADR 0347 and ADR 0348.
> References below to the Rust Host being the default describe the state when
> this slice was planned.

## Goal

Introduce the Python Host alongside the then-shipped Rust Host. The completed
slice proved the cross-language control boundary and the first durable,
permissioned capability before later slices replaced the Rust runtime.

## Contract

The source of truth is `packages/host-protocol/proto/agent_host/v1/host.proto`.
The Python Host serves it over a local Unix domain socket. The Electron Main
client is the only desktop-side client in the production architecture; the
Node test client uses the same module and is not a second Host authority.

The slice includes:

- Authenticated RPCs using a per-process token passed over private stdin,
  with `Health` and `Handshake` for the trusted Electron Main Principal.
- Host-owned SQLite sessions and monotonic Event Revisions.
- Session-scoped `workspace.read` Capability Grants bound to the project root.
- A bounded `Read` ToolCall with descriptor-anchored path containment,
  protection against symlink replacement, and structured content.
- Permission denial before a grant and idempotent retry after a grant.
- Snapshot and event subscription primitives for reconnect recovery.

## Acceptance

1. Python unit and real gRPC tests prove path containment, grant enforcement,
   authentication, transaction rollback, idempotency and lifecycle safety.
2. Protobuf generation is reproducible from the shared source.
3. A Node client connects over a Unix socket, handshakes, creates a Session,
   observes the permission denial, grants `workspace.read`, reads a fixture,
   retries with the same idempotency key, and receives a newer Snapshot/Event
   Revision. Event subscription, cancellation, reconnect, token rotation and
   database recovery are exercised across an actual Host process restart.
4. A real Electron Main process runs the same flow using the same gRPC client
   module. At the time of this slice, the Rust Host remained the default until
   the replacement was validated against the full existing contract.

## Not in this slice

- Replacing Rust Host startup or SQLite data. Those follow-up changes were
  completed by ADR 0347 and ADR 0348.
- Turn/Task/Lease execution ownership beyond the Session and ToolCall fields.
- MCP, plugins, Shell, Write, browser, network and credential capabilities.
- Remote Host transport.
- Renderer-to-Host access.
- Windows Named Pipe implementation and packaged Python distribution.
- Grant revocation and idempotent Session/grant creation.

## Implementation scope and validation

The executable contract and limits are recorded in the
[slice specification](../spec/02-architecture/07-python-host-vertical-slice.md).
The shared process scenario is `scripts/e2e/python-host-scenario.mts`; both
Node and the isolated Electron Main entry execute it. The Electron profile,
socket, SQLite database, and fixture project are temporary and independent of
the user's installed application.

The request branch is `codex/python-host-vslice`, based on local baseline
`319b140310580cbd0d7f6e8594f3dad240801867`. This reinitialized repository has no
configured remote. Validation applies to the uncommitted request worktree,
not a remote integration candidate. Commit and remote delivery require the
user's request.

## Validation record (2026-10-29)

- Python tests: 27 passed under both normal and private (`077`) umasks,
  including database-directory privacy, RPC
  authentication, path containment, rollback, idempotency and lifecycle.
- Node process scenario: passed; timeout and repeated-interruption regressions
  first reproduced escaping descendants, then passed after process-group cleanup
  and interruption handling were fixed.
- Real isolated Electron Main scenario and desktop build: passed.
- Desktop TypeScript check and repository lint: passed.
- Locked Protobuf regeneration: byte-identical to the checked-in modules.
- Default local protocol resolution and relative documentation links: passed.
- Independent review covered the full task diff against the baseline above.
  The database-directory privacy and timeout cleanup findings were reproduced
  before their fixes and covered by runnable regressions.

The request worktree contains the tested changes and remains uncommitted.
There is no remote main or PR integration candidate to validate. No normal
desktop UI, packaged installer, Windows transport, retired Rust data migration,
or a real Provider was exercised.

## Reference adaptation

CodeVault recorded two design queries: `local grpc host authentication` /
`descriptor relative path containment` (no hits), then `path containment` /
`Unix socket` / the Chinese term for idempotency (nine hits). Two entries were evaluated:
`restartable-ipc-host-boundary` was adapted for request deadlines and lifecycle
ownership; gRPC supplies correlation and transport. `idempotent-batch-ingestion`
was rejected because partial batch results do not match an atomic ToolCall
result/event transaction. Statistics: two queries, one adapted entry and one
rejected entry; query adoption and evaluated-entry adoption are both 50%.
