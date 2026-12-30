# 07: Push Event Ring Buffer, Lean UDS Framing, and Sidecar Bundle Consolidation

Spec: [spec.md](../spec.md)
Blocked by: 02, 05
Status: ready-for-agent

**What to build:** Upgrade Local Host event delivery from 1-second polling with hard 16/4 subscription caps to a commit-hook-driven push event ring buffer supporting backpressure and `Last-Event-ID` resume (never dropping critical terminal/permission events per ADR 0343), reduce redundant serialization overhead on the local UDS Internal Control Plane, and consolidate the Agent Runtime sidecar bundle from 123 fragmented chunks into compact logical chunks.

## Acceptance criteria

- [ ] Committed Local Host store writes publish directly to a bounded in-memory ring buffer; subscribers receive pushed events without the 1-second fallback poll timer.
- [ ] Hard-coded 16 total / 4 per-Session subscription caps are removed in favor of bounded per-subscriber queues with explicit backpressure, `Last-Event-ID` / `Event Revision` resume, and Snapshot resync fallback on overflow.
- [ ] Critical terminal and permission events are never dropped under pressure (verified by concurrency and slow-subscriber tests per ADR 0343).
- [ ] Redundant double-encoding overhead on same-machine UDS control-plane calls is reduced while keeping Extension Plane contracts JSON-based and preserving all RPC semantics.
- [ ] Agent Runtime sidecar bundle output consolidates from ~123 chunks down to a compact set of logical chunks (target 3–5), reducing startup module parsing overhead without breaking sidecar execution.
- [ ] Concurrency tests verify 32+ active Sessions / 64+ Event Subscriptions with monotonic revisions, clean disposal on disconnect/shutdown, and zero listener leaks.

## Comments
