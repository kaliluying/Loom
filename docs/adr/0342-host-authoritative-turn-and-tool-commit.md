# ADR 0342: Host-authoritative Turn and ToolCall commit

- Status: Accepted for design
- Date: 2026-10-29

## Context

The Agent Runtime drives a non-deterministic model loop, but the durable
transcript, tool side effects, usage, and notifications need one commit
authority that survives stale runtimes and lost connections.

## Decision

The Python Host will own durable Turn and Task state and issue an Execution Lease for the Node Agent Runtime. The Agent Runtime owns the in-memory Agent Loop and model stream, but its Host requests are relayed by Electron Main, the sole direct gRPC client of the Local Host. Every system ToolCall crosses the Host's single execution boundary. Host events carry tool progress and lifecycle state; model token deltas stay on the Agent Runtime-to-desktop path. Large tool outputs use Host-managed Artifacts rather than unbounded inline payloads. The Agent Runtime submits a Turn Result Proposal through Electron Main, and the Host validates lease, ownership, idempotency, and cancellation state before atomically committing terminal transcript, usage, notifications, and Turn status.

## Consequences

- A disconnected or stale Agent Runtime cannot commit a different Session's Turn.
- Tool side effects, terminal state, usage, and notifications have one commit authority.
- The privileged Host is not placed on the high-frequency model-token path.
- Large outputs remain bounded and can be fetched or previewed independently.
- Lease expiry and explicit idempotency make retry behavior observable instead of implicit.
