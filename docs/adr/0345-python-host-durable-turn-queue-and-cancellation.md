# ADR 0345: Durable Python Host turn queue and cancellation

- Status: Accepted for implementation
- Date: 2026-10-29
- Related: ADR 0338, ADR 0341, ADR 0342, ADR 0343, ticket 06

## Context

The Python Host vertical slice now exposes queue admission, explicit dispatch,
and cancellation as public Host RPCs. A turn can outlive the Electron request
that admitted it, and a Runtime result can race a user cancellation. Queue
state therefore cannot live in the renderer or in an in-memory Electron
collection. The existing lease and runtime-generation fences must remain the
authority for every terminal result.

## Decision

1. Python Host owns the durable per-Session turn queue in SQLite. A Session has
   at most one `running` or `cancellation_requested` root Turn and at most eight
   `queued` Turns.
2. Queue admission is FIFO and dormant. `StartNextTurn` is the only operation
   that dispatches a queued Turn; Host restart never replays queued work.
3. Cancelling a queued Turn commits `cancelled` immediately and it cannot be
   dispatched. Cancelling an active Turn first commits
   `cancellation_requested`, then Electron Main asks the Runtime sidecar to
   abort it; only the Runtime-owned cancelled proposal may complete the Turn.
4. A cancelled proposal may bypass lease expiry only when the durable row is
   already `cancellation_requested`. A still-running Turn must fail lease
   fencing before it can submit a cancelled result.
5. Active cancellation idempotency includes the lease token. A retry with the
   same token can recover a lost response; a stale token cannot reuse the
   cached response. Session, owner, runtime-generation, task, and lease checks
   remain enforced at their respective RPC boundaries.
6. The new RPCs and capability are additive to protocol version 1. Existing
   clients can continue to use `BeginTurn`; no persisted schema version bump is
   required for this queue slice.

## Consequences

### Positive

- Queue order, cancellation intent, and terminal outcomes survive process
  boundaries and can be recovered through Snapshot and event replay.
- Late successful results cannot overwrite an acknowledged cancellation.
- Explicit dispatch makes restart behavior predictable and avoids accidental
  provider work.

### Negative

- Electron Main must coordinate Host cancellation and Runtime abort before it
  can commit the terminal result.
- A cancelled Runtime must retain the Host lease long enough to submit its
  terminal proposal; if it is lost, the Host keeps the durable cancellation
  intent for recovery and rejects normal completion.
- Queue operations add public RPC and integration-test surface.

## Alternatives rejected

- Renderer-owned queues were rejected because renderer reloads and duplicate
  requests would lose ordering and cancellation intent.
- Automatic replay after Host restart was rejected because it can repeat
  provider work without a user decision.
- Accepting a cancelled result directly from any Runtime was rejected because
  it would bypass the active lease fence and allow stale work to manufacture a
  terminal state.
