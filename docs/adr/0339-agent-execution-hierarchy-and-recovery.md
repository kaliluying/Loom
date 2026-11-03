# ADR 0339: Session-owned Agent execution hierarchy and recoverable state

- Status: Accepted for design
- Date: 2026-10-29

## Context

Turn and delegated work need one owner for ordering, permission scope,
cancellation, and resource accounting, and a lost connection must not make
durable state depend on replaying transient streams.

## Decision

The Agent Host will model execution as `Session → Turn → Task/ToolCall`. A Session may have only one active root Turn; additional root requests are queued or explicitly rejected by policy, while Tasks and ToolCalls may run within that Turn according to Host admission limits. A Task is a delegated execution owned by its parent Turn rather than a new user Session. ToolCalls use explicit admission, permission, queueing, execution, streaming, terminal, interrupted, and Unknown Outcome states. Durable state is authoritative and event delivery uses monotonic Event Revisions plus reconnectable Snapshots; high-frequency token and progress deltas are not required to be replayable. Side-effecting commands accept idempotency keys, and Protobuf contracts evolve through versioned packages with additive changes within a version.

## Consequences

- Transcript ordering, permission ownership, cancellation scope, and resource accounting have one root Turn per Session.
- Child Agent work can be asynchronous without becoming an unowned top-level conversation.
- A lost response cannot be treated as a failed side effect; callers must be able to inspect or resolve an Unknown Outcome.
- Renderer reload and Host reconnect can rebuild durable state without replaying every transient stream delta.
- A client retry cannot silently duplicate a mutating operation when the original result was committed before the connection failed.
