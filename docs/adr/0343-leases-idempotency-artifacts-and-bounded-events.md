# ADR 0343: Leases, idempotency, Artifacts, and bounded Host events

- Status: Accepted for design
- Date: 2026-10-29

## Context

A Host restart or reconnect can leave an old Runtime believing it still owns a
Turn, and an unacknowledged response can hide whether a side effect already
committed. Large outputs and slow clients must not exhaust the control plane.

## Decision

Host execution leases are bound to Session, Turn, Task, and Runtime Generation and are renewed by Electron Main on behalf of the Node Agent Runtime. Reconnection requires explicit lease and state validation; a new Runtime cannot silently adopt an old Turn. Side-effecting requests persist an idempotency key and request hash, returning the original result for an identical retry and rejecting a conflicting payload. Large or binary outputs are immutable Host-managed Artifacts. Event subscriptions use per-client bounded queues, monotonic revisions, priority rules, and Snapshot recovery; terminal and permission events are never dropped, while high-frequency deltas may be coalesced or discarded.

## Consequences

- Stale processes cannot submit results after a restart or lease change.
- Lost responses do not force the Host to guess whether a side effect should run again.
- Large results do not block the control plane or pollute the project workspace.
- Slow clients cannot exhaust Host memory or block unrelated execution.
