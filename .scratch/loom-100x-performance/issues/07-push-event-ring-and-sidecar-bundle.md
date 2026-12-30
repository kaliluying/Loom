# 07: Push Event Ring Buffer, Lean UDS Framing, and Sidecar Bundle Consolidation

Spec: [spec.md](../spec.md)
Blocked by: 02, 05
Status: done

**What to build:** Upgrade Local Host event delivery from 1-second polling with hard 16/4 subscription caps to a commit-hook-driven push event ring buffer supporting backpressure and `Last-Event-ID` resume (never dropping critical terminal/permission events per ADR 0343), reduce redundant serialization overhead on the local UDS Internal Control Plane, and consolidate the Agent Runtime sidecar bundle from 123 fragmented chunks into compact logical chunks.

## Acceptance criteria

- [x] Committed Local Host store writes publish directly to a bounded in-memory ring buffer; subscribers receive pushed events without the 1-second fallback poll timer.
- [x] Hard-coded 16 total / 4 per-Session subscription caps are removed in favor of bounded per-subscriber queues with explicit backpressure, `Last-Event-ID` / `Event Revision` resume, and Snapshot resync fallback on overflow.
- [x] Critical terminal and permission events are never dropped under pressure (verified by concurrency and slow-subscriber tests per ADR 0343).
- [x] Redundant double-encoding overhead on same-machine UDS control-plane calls is reduced while keeping Extension Plane contracts JSON-based and preserving all RPC semantics.
- [x] Agent Runtime sidecar bundle output consolidates from ~123 chunks down to a compact set of logical chunks (target 3–5), reducing startup module parsing overhead without breaking sidecar execution.
- [x] Concurrency tests verify 32+ active Sessions / 64+ Event Subscriptions with monotonic revisions, clean disposal on disconnect/shutdown, and zero listener leaks.

## Comments

- **Merged:** `kaliluying/loom-t07-push-ring` (`19175e5c50f8c8628a6f9a1ed75b9f678cd1da14`) -> `feat/loom-100x-performance` merge commit `5213b0343f2a66a8c90a198b5becd34467fa80a3`.
- **Key improvements & invariants:**
  - `eventSubscriptions`: `4/20 -> 20/20` (`8.346ms`); 32 sessions / 64 concurrent push streams verified with `Last-Event-ID` resume and clean disposal (`62.3ms` integration / `67.9ms` worker).
  - Commit-hook-driven bounded ring buffer publishes only on commit (never on rollback) and preserves critical terminal/permission events under slow-subscriber backpressure per ADR 0343.
  - `ExecuteDesktopRpc` uses native `JSON.stringify` instead of canonical sorted/ASCII-escaped JSON.
  - `agent-runtime/dist-bundle` consolidated from `123 JS chunks -> 3 JS bundles` (plus 2 WASM assets).
- **Verification:**
  - Worker branch reported `agent-runtime` 1601 tests passed.
  - Integration branch: `pnpm --filter @loom/node-host build && pnpm --filter @loom/node-host test`: 145/145 passed (39.5s).
  - `pnpm --filter @loom/agent-runtime build`: passed.
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.2s).
  - `pnpm check:architecture`: passed (21 new source files, none > 800 LOC).
  - `pnpm lint:biome`: passed (1259 files, 0 issues).
