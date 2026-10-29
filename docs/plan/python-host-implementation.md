# Python Host Implementation Record

Date: 2026-10-29
Status: Implementation in progress; Ticket 06 candidate resolved on 2026-10-29.

## Scope and sources

Implement the complete [migration spec](../../.scratch/python-host-agent-foundation/spec.md)
using the 38-ticket [dependency graph](../../.scratch/python-host-agent-foundation/README.md).
The user's invocation of `implement-spec` requests implementation of this
scope. Keep the normal Rust-backed startup until each platform's explicit
cutover gates pass.

The user confirmed all four proposed test seams on 2026-10-29. Working spec
and 38 individual tickets are published to the configured local tracker at
`.scratch/python-host-agent-foundation/`, preserving ticket numbers and direct
dependencies. The draft documents remain historical planning sources.

## Integration state

- Worktree: `/Users/gml/code/Loom-python-host-vslice`.
- Integration branch: `codex/python-host-integration`.
- Imported baseline: `319b140310580cbd0d7f6e8594f3dad240801867`.
- Shared migration baseline: `9421cc1ac881c62b0b99297bb92008e41201bbb1`.
  Includes the existing migration slice, specifications, local tracker, and
  approved agent-skill configuration. Workers start from this reproducible tip.
- No Git remote is configured. Remote-main freshness, PR integration, and
  remote delivery cannot be claimed. Local integration must stay separate
  from the unborn primary `main` checkout.

## Confirmed test seams

1. **Trusted control and recovery:** production Electron Main client ->
   real gRPC -> Python Host -> isolated database and workspace. Extend the
   existing shared process scenario; its Node entry is diagnostic reuse.
   Catches authentication, permission scope, retry conflict, atomic result/
   event persistence, restart, and stream recovery. Does not establish
   rendered UI behavior or installer compatibility.
2. **Agent execution:** extend that scenario through the real Node Runtime
   and Pi integration, with a deterministic Provider fixture only at the
   external model boundary. Catches Turn/Task ownership, lease fencing,
   tool routing, cancellation, terminal commits, usage, and context recovery.
   Does not establish live Provider compatibility or rendered interaction.
3. **Controlled boundary regressions:** existing public Host service/store
   interfaces and real temporary files/processes, with controlled fault/time
   injection. Catches transaction rollback, revocation races, path replacement,
   bounds, stale generations, and process cleanup. Does not replace the
   cross-process or user-path gates.
4. **Desktop and platform acceptance:** existing Renderer -> Preload -> Main
   paths in isolated profiles, followed by clean packaged startup on each
   claimed operating system and architecture. Catches visible permission/
   transcript workflows, reload, installed resource discovery, and native
   lifecycle behavior. Acceptance on one platform does not establish another;
   fixture Providers do not establish paid-service behavior.

Use one failing test followed by its minimal implementation at a confirmed
seam. Mock only actual external boundaries. Retain test failures and passing
commands as ticket evidence. Do not use a live user profile, credentials,
paid APIs, or `verify:ui:*`.

## Dispatch and integration

The initial graph frontier is 01, 02, 03, and 32. A graph-ready ticket still
requires its environment and shared baseline.

- 01: retry-safe Session creation and Read grant.
- 02: authenticated Session/project-scoped revocation and redacted audit.
- 03: bounded event subscription and recovery.
- 32: real Windows Named Pipe feasibility and authenticated control.

Give each implementer a dedicated branch/worktree from the shared integration
tip, the spec/ticket pointers, the confirmed seams, and its ownership scope.
The first three tickets touch shared protocol, store, and service modules:
isolate their worktrees and serialize integration with conflict review.
Refresh each worker against the current integration tip before accepting it.
Use a merger worker for reviewed integration; keep local `main` untouched.

Recompute the ready frontier after each accepted ticket. Resolve a ticket
only when its acceptance criteria and actual verification evidence are
recorded under `## Comments`. Triage readiness alone does not close work.

After the full graph is accepted, use `code-review` against the fixed
integration baseline, fix confirmed findings, and rerun affected gates.
Clean up only this implementation's merged worker worktrees, preserving any
unmerged or unaccepted work and its evidence.

## Known environment gates

The current host reports Darwin. Real Windows transport/file/package acceptance
and clean Linux package acceptance are not established by this environment.
Ticket 32 and downstream Windows work cannot be closed through simulation.
These gaps do not block independent Unix implementation, but they block their
platform cutovers and final Rust retirement.

## Preparation validation

On 2026-10-29, in the worktree above:

- Existing `apps/python-host/.venv/bin/python -m pytest -q`, run from
  `apps/python-host/`: 27 passed in 5.00 seconds.
- `pnpm check:agent-policy`: passed.
- `git diff --check`: passed.
- All 38 ticket IDs, topological dependency edges, initial frontier, and
  this record's Markdown links: checked.

These tests ran against the uncommitted existing slice on the imported
baseline, not a committed integration candidate. The existing process
scenarios, desktop typecheck/build, generated-contract check, and platform
acceptance were not rerun during preparation.

Test seams are confirmed. No new ticket completion, full baseline acceptance,
or cross-platform acceptance is claimed by the preparation evidence.

## Ticket 06 candidate

Ticket 06 adds the bounded per-Session root queue and explicit cancellation
state machine without introducing a background worker or automatic replay. The
Python Host owns durable admission and fencing; Electron Main/Runtime remains
responsible for stopping active model work and submitting the final cancelled
proposal.

Implemented in the dedicated worktree `/Users/gml/code/Loom-python-host-ticket06`:

- Additive `EnqueueTurn`, `StartNextTurn`, and `CancelTurn` RPCs, plus queue
  position, cancellation, and idempotency fields.
- FIFO queue admission capped at eight queued Turns per Session, explicit
  dispatch, queued cancellation, active cancellation fencing, and restart
  behavior that keeps queued work dormant.
- Store, gRPC service, shared TypeScript client, and real Node/Electron process
  scenario coverage for queue order, retry identity, cancellation-versus-result
  races, and explicit post-restart dispatch.

Candidate validation completed in this worktree. The full Python Host suite
passed 82 tests; the shared Node and Electron scenarios passed; Host Runtime
build, Desktop build, Desktop typecheck, Node syntax, and diff checks passed.
The combined E2E command initially hit an existing cleanup assertion; the
isolated cleanup runner passed 2/2 on rerun. This remains a task candidate, not
an integrated or pushed change.

## Shared baseline verification and dispatch

Candidate: `9421cc1ac881c62b0b99297bb92008e41201bbb1`.
Base: `319b140310580cbd0d7f6e8594f3dad240801867` (local imported baseline).
Environment: existing macOS Node/pnpm, Python virtual environment, and Electron;
no dependency installation, real Provider, or user profile.

- `pnpm test:e2e:python-host`: passed shared real-Host Read/restart scenario
  and both process-cleanup regressions.
- `pnpm test:e2e:python-host-electron`: passed production Main client to real
  Python Host in isolated Electron after the desktop build. Build reports
  existing large-chunk warnings; this is not packaged/UI acceptance.
- `pnpm check:agent-policy`: passed.
- Explicit staged-file whitespace and sensitive-artifact scans: passed before
  the shared baseline commit.
- Tickets 01, 02, and 03: active in separate dedicated worktrees.
- Ticket 32: blocked on a real Windows environment; independent work continues.

CodeVault query `88f221095fa7498b88da091055b0f68c` evaluated idempotent batch
ingestion and legacy bootstrap patterns. Batch partial-success semantics were
rejected in favor of existing SQLite request-hash transactions. Legacy bootstrap
is deferred to upgrade tickets 26-28 after the actual mapping is established.
These decisions are recorded in local CodeVault usage; no framework was added.

## Accepted recovery slice

Integration candidate: `0f545c3c357e7a9b5a6d5253035a7ed752303d1b` on
`codex/python-host-integration`. Tickets 01, 02, and 03 are resolved in the
local tracker. The candidate includes the final assertion repair for the
additional read audit events and was verified with the existing macOS Node,
pnpm, Python, and Electron environment.

- `apps/python-host/.venv/bin/python -m pytest -q` from `apps/python-host/`:
  58 passed.
- `pnpm test:e2e:python-host`: passed the real-process Read/retry, revoke,
  audit, recovery, restart, overflow, and cleanup scenarios.
- `pnpm test:e2e:python-host-electron`: passed the isolated Electron Main ->
  Python Host boundary scenario.
- Desktop TypeScript typecheck, Node syntax checks, and Electron build passed;
  the build retained the existing large-chunk warning.

This evidence covers the trusted Host/recovery slice only. It does not prove
the full Renderer user path, packaged startup, live Provider compatibility,
Windows transport, or Python Host default cutover.

## Next dispatch

Ticket 04 (no-tool Turn through the real Node Agent Runtime) was dispatched
to `/Users/gml/code/Loom-python-host-ticket04` from this integration tip. Its
work must preserve the normal Rust startup path and use only a local
deterministic Provider fixture. Ticket 21 has a prepared worktree at
`/Users/gml/code/Loom-python-host-ticket21`; implementation remains pending
agent capacity and must be integrated only after the current branch is
refreshed with the accepted recovery slice.
