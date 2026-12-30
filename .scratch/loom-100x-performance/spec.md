# Spec: Loom 100x Performance & Architecture Evolution (Phase 1–3)

Status: ready-for-agent
Feature-Slug: loom-100x-performance
Scope: Phase 1 (Eliminate Waste) + Phase 2 (Core Architecture & Data Flow) + Phase 3 (Execution Paradigm & Concurrency)

## Problem Statement

Users running Loom on capable local hardware (Apple Silicon, 12+ cores, 16+ GiB RAM) experience avoidable latency, storage amplification, UI jank, and wasted model tokens during normal coding sessions:

- Persistence writes amplify a single tool result 4–5x across duplicated JSON columns, repeated system prompts, and unindexed JSON extractions, inflating SQLite and WAL I/O and slowing long-Session recovery and history navigation.
- Internal hot-path serialization still uses Python-era recursive cloning, key sorting, and per-character non-ASCII escaping, wasting CPU and inflating CJK payloads by ~37%.
- Workspace file search (`Glob`/`Grep`) blocks the event loop with synchronous directory walks, performs repeated stat syscalls inside sort comparators, ignores the existing asynchronous file index, and cuts off `Grep` scans at 128 KiB, forcing repeated model retries.
- Every shell `ToolCall` spawns a full login shell (`bash -lc`) and caches large raw stdout/stderr payloads in the idempotency store, adding unnecessary process startup tax and database bloat.
- Local Host and Trusted Host Client both load `.proto` files synchronously at startup, while the Agent Runtime sidecar ships as 123 fragmented chunks, slowing cold start.
- Local Host event streams rely on hard-coded subscription caps (`16` total / `4` per Session) and 1-second fallback polling, constraining multi-window and multi-subagent collaboration.
- Long Sessions degrade renderer responsiveness because the chat transcript lacks window virtualization, streaming tokens trigger broad updates, and heavy visualization/highlighting chunks load eagerly.
- The Agent Runtime concentrates too many responsibilities inside a monolithic runtime module, runs synchronous inline compaction at 90% budget (freezing the Turn for tens of seconds), keeps bloated tool outputs verbatim until compaction, loses Prompt Cache hits across Turns, serializes mixed `Task` and read batches plus disjoint file edits, and caps delegated `Task` concurrency at a hard-coded `10`.

## Solution

Deliver a staged, backward-compatible performance and architecture program across three phases without adding hardware, removing features, weakening security or durability contracts, or requiring users to delete existing data:

- **Phase 1 — Eliminate Wasted Work:** Restrict Python-compatible canonical JSON escaping strictly to legacy idempotency-hash verification; use native JSON on internal hot paths; add a bounded LRU prepared-statement cache without descriptor-cloning row copies; fix composite-index-defeating `OR` queries; track monotonic `Event Revision` in memory; remove comparator stat calls in workspace search and adopt the shared asynchronous file index with an async `rg` fast path and multi-MB streaming `Grep`; align shell execution with cached login `PATH` snapshots and `Artifact`-backed spillover for large outputs; and precompile static protobuf descriptors for fast cold start.
- **Phase 2 — Core Data Flow & Architecture Refactor:** Upgrade SQLite in place to schema v23 with content-addressed deduplication (for repeated system prompts, large tool results, and workspace snapshots), slim Turn result records, a unique `(session_id, session_seq)` index on Turn messages for direct `around` lookup, and FTS5 for content search; replace polling-based capped event streams with a push-based bounded ring buffer backed by commit hooks with backpressure and `Last-Event-ID` resume; reduce redundant local UDS serialization; consolidate Agent Runtime sidecar chunks; virtualize the desktop chat transcript with `rAF`-batched tail streaming and lazy-loaded Mermaid/Shiki/Cytoscape bundles; and decompose the monolithic runtime module using expand-contract refactoring while keeping external behavior identical.
- **Phase 3 — Execution Paradigm Shift:** Amend context-compaction and parallel-execution ADRs to introduce tiered observation aging (folding stale large tool outputs into resumable handles), off-critical-path speculative pre-compaction at 70% budget with O(1) atomic swap at 90%, cache-friendly stable prompt prefix ordering, path-level read-write lock DAG scheduling across reads, read-only `Task` delegates, disjoint edits/writes, and read-only shell commands, an adaptive delegated-subagent concurrency pool, and per-Session/worktree persistent isolated shell workers with automatic process-group isolation fallback for long-running or risky commands.

## User Stories

1. As a Loom user, I want fast internal JSON handling across Local Host storage and display paths, so that large tool outputs and CJK code snippets incur minimal CPU and storage overhead.
2. As a Loom user with existing persisted history, I want legacy idempotency hash verification to remain byte-compatible after serialization changes, so that previously committed ToolCalls replay safely without false conflicts.
3. As a Loom user, I want Local Host SQLite queries to reuse compiled statements and avoid unnecessary row cloning, so that Session lists, snapshots, and message lookups stay snappy under concurrency.
4. As a Loom user in a long Session, I want message lookup by ID and upsert operations to hit composite indexes cleanly, so that appending or promoting messages does not degrade linearly with Turn size.
5. As a Loom user, I want `readEventsAfter` to skip redundant `MAX(revision)` queries when no new commits occurred, so that idle or reconnecting clients consume minimal Host CPU.
6. As a Loom user searching a large repository, I want `Glob` to stat each candidate at most once and leverage an incremental asynchronous file index, so that file discovery returns in milliseconds without blocking the Host event loop.
7. As a Loom user running `Grep`, I want streaming multi-MB search powered by `rg` when available (with automatic safe fallback when absent), so that matches beyond 128 KiB are found without forcing extra Agent retries.
8. As a Loom user relying on workspace security boundaries, I want `Glob` and `Grep` optimizations to preserve sensitive-path filtering, symlink escape protection, and no-follow regular file reads, so that speedups never leak protected files.
9. As a Loom user invoking Bash ToolCalls, I want commands to execute via non-login `bash -c` using the cached per-process login-shell `PATH` snapshot, so that short commands avoid slow login rc startup while keeping my toolchain accessible.
10. As a Loom user running verbose shell commands, I want large stdout and stderr payloads spilled to Host-managed `Artifact` references rather than stored verbatim in idempotency records, so that database size stays compact while retry replay and conflict detection remain intact.
11. As a Loom user opening Loom, I want Local Host and Trusted Host Client to load precompiled static protocol descriptors instead of parsing `.proto` files synchronously at runtime, so that cold start reaches serving readiness faster.
12. As a Loom user with an existing `python-host/host.sqlite` database (v21 or v22), I want schema v23 upgrades to happen automatically in place without deleting, renaming, or copying my data directory, so that all prior Sessions, Turns, and Artifacts remain intact.
13. As a Loom user accumulating long coding Sessions, I want repeated system prompts, large tool results, and binary workspace snapshots deduplicated via content-addressed storage, so that disk usage and WAL writes drop by 5x–8x.
14. As a Loom user committing Turns, I want Turn result records to omit duplicated full message arrays and read messages from the single source of truth, so that committing a Turn does not rewrite entire transcripts multiple times.
15. As a Loom user jumping to a specific message in a long Session (`around`), I want direct indexed range lookup via `(session_id, session_seq)` without temporary B-tree sorting, so that deep history navigation stays constant-time.
16. As a Loom user searching Session history, I want content search backed by SQLite FTS5 instead of redundant JSON text blobs, so that full-text queries stay fast as history grows.
17. As a Loom user running multiple desktop windows and concurrent subagents, I want Local Host Event Subscriptions delivered via a push-based bounded ring buffer with backpressure and `Last-Event-ID` resume instead of 1-second polling and hard 16/4 caps, so that high-concurrency collaboration never stalls or drops terminal/permission events.
18. As a Loom user running same-machine Local Host IPC, I want redundant double-encoding over the local Unix domain socket reduced while keeping extension boundaries cleanly JSON-based, so that large payloads traverse the Internal Control Plane with lower latency and memory churn.
19. As a Loom user launching Agent Runtime sidecars, I want the sidecar bundle consolidated from 123 fragmented chunks into compact logical chunks, so that process startup and module parsing take less time.
20. As a Loom user viewing long conversations in the desktop app, I want a window-virtualized chat transcript with `ResizeObserver`-cached item heights, so that scrolling remains smooth and DOM node count stays bounded regardless of conversation length.
21. As a Loom user watching streaming model responses, I want incoming token deltas batched per animation frame and confined to the active trailing block, so that long histories do not re-layout on every token.
22. As a Loom user opening Loom for the first time, I want heavy diagram and syntax-highlighting engines (Mermaid, Shiki languages, Cytoscape) loaded lazily on demand, so that initial render stays lightweight.
23. As a maintainer and user benefiting from faster reliability improvements, I want the monolithic Agent Runtime decomposed into focused modules for context/compaction, tool scheduling, session persistence/transport, and subagent coordination without altering external behavior, so that future changes remain safe and maintainable.
24. As a Loom user working through long coding Turns, I want stale large tool outputs older than N turns folded into compact handles (path, hash, summary, on-demand reread reference), so that working context density increases without permanently losing information.
25. As a Loom user approaching the context limit, I want speculative background pre-compaction starting at 70% budget and swapping atomically at 90% in under 5 ms, so that I no longer experience tens-of-seconds synchronous pauses.
26. As a Loom user making repeated turns against cloud providers, I want volatile metadata moved after the stable system prompt and tool schema prefix, so that Prompt Cache hit rates stay high and input latency/cost decrease.
27. As a Loom user asking the Agent to inspect and modify independent modules, I want a path-level read-write lock DAG scheduler to run reads, read-only `Task` delegates, disjoint edits/writes, and read-only shell commands in parallel while strictly serializing conflicting paths, so that multi-file tasks complete significantly faster without data races.
28. As a Loom user orchestrating large research or refactoring efforts, I want delegated `Task` concurrency governed by an adaptive pool based on provider rate limits and memory pressure rather than a fixed cap of 10, so that throughput scales safely with workload and environment.
29. As a Loom user whose Agent runs rapid sequences of short shell commands, I want per-Session/worktree persistent isolated shell workers with framing for cwd and exit code, falling back automatically to isolated process groups for long-running or risky commands, so that command dispatch overhead drops to sub-millisecond while preserving timeout, cancellation, permission, and cleanup contracts.
30. As an engineer validating this program, I want a reproducible benchmark suite and differential equivalence harness covering every optimized subsystem, so that every claim is measured and every regression is caught before integration.

## Implementation Decisions

- **Architecture and Frozen Boundaries (ADR 0351, 0342, 0343):**
  - Preserve the frozen layering: Renderer -> Preload IPC -> Electron Main -> Local Host (Node-only) / Node Agent Runtime -> pi-ai / pi-agent-core.
  - Local Host remains the exclusive owner of SQLite, opening the existing `python-host/host.sqlite` path in place with no parallel storage or Python fallback.
  - Maintain Execution Lease fencing, Runtime Generation checks, persisted idempotency keys with request-hash conflict rejection, Host-managed `Artifact` spillover, and never-drop delivery for critical terminal and permission events.
- **Hot-Path Serialization & SQLite Access:**
  - Isolate canonical sorted/ASCII-escaped JSON strictly to legacy idempotency-hash verification paths; internal writes, reads, and display encoding use native JSON serialization.
  - Add a bounded LRU prepared-statement cache on the Host store and eliminate per-row descriptor cloning on hot read paths.
  - Replace `OR (message_id IS NULL AND json_extract(...))` patterns with index-friendly lookup predicates so composite indexes are fully utilized.
  - Maintain an in-memory monotonic `Event Revision` counter on the Host store so `readEventsAfter` short-circuits when the client is already current.
- **Workspace Search & Security:**
  - Eliminate comparator-internal stat calls via Schwartzian precomputation.
  - Reuse the shared asynchronous incremental file index (`fs-index` powered by git tracking and watcher invalidation) and add an asynchronous `rg` fast path with graceful fallback to async traversal.
  - Raise `Grep` scanning limits beyond 128 KiB via streaming search while keeping result pagination caps to protect context budgets.
  - Retain sensitive-path filtering, realpath containment checks, and no-follow regular file reads identically.
- **Shell Execution & Protocol Loading:**
  - Align with ADR 0045 by keeping one-time per-process login-shell `PATH` probing (bounded timeout, last-line extraction, graceful fallback) while executing routine commands with non-login `bash -c` and injected cached `PATH`.
  - Spill large stdout/stderr payloads to Host-managed `Artifact` references, keeping compact metadata and hashes in idempotency records.
  - Precompile static protobuf descriptors during build and eliminate runtime synchronous proto file loading in both Local Host and Trusted Host Client.
- **Schema v23 In-Place Migration:**
  - Bump schema version to 23 with transactional upgrade paths from v21 and v22, verified by upgrade tests and restart/recovery checks.
  - Introduce content-addressed storage for repeated system prompts, large tool results, and workspace snapshots.
  - Remove duplicated full `messages` arrays from Turn result payloads; reconstruct results from the canonical Turn messages store when needed for replay.
  - Denormalize `session_id` and monotonic `session_seq` with a unique index on Turn messages to enable direct indexed `around` window queries.
  - Replace redundant JSON-wrapped `search_text` storage with an FTS5 virtual table kept in sync via triggers or transactional writes.
- **Event Bus, Transport & Bundling:**
  - Attach a commit-hook publisher on the Host store feeding a bounded in-memory ring buffer per stream scope.
  - Support client backpressure, `Last-Event-ID` / `Event Revision` resume with snapshot fallback on overflow, removal of the 1-second fallback poll timer, and removal of the fixed 16/4 subscription ceiling while preserving memory bounds and critical-event guarantees.
  - Reduce redundant JSON-in-Protobuf double encoding on the local UDS Internal Control Plane where compatible, keeping Extension Plane payloads JSON-encoded.
  - Consolidate the Agent Runtime sidecar bundle from 123 fragmented chunks into a compact set of logical chunks (target 3–5).
- **Renderer Virtualization & Streaming:**
  - Virtualize the chat transcript list using cached measured heights updated via `ResizeObserver` so visible DOM stays bounded.
  - Batch streaming token deltas with `requestAnimationFrame` and restrict updates to the active trailing block while preserving memoized settled blocks.
  - Code-split Mermaid, Shiki language grammars, and Cytoscape for lazy on-demand loading.
- **Runtime Modular Decomposition (Expand-Contract):**
  - Incrementally extract cohesive modules from the monolithic Agent Runtime: Context/Compaction, Tool Scheduler, Session Persistence/Transport, and Subagent Coordinator.
  - Preserve all external behavior and public contracts; update the architecture hotspot ratchet baseline downward after extraction.
- **Phase 3 ADR Amendments (Required Before/Alongside Behavior Changes):**
  - Amend ADR 0061 / ADR 0064 to authorize tiered observation aging (folding stale large tool outputs into resumable handles), off-critical-path speculative pre-compaction at 70% budget with O(1) atomic swap at 90% (keeping the hard limit guard non-negotiable), and cache-friendly stable prompt prefix layout.
  - Amend the parallel-read-batches ADR and ADR 0062 to replace coarse tool-name serialization with a path-level read-write lock DAG scheduler (allowing reads, read-only `Task` delegates, disjoint edits/writes, and classified read-only shell commands to execute concurrently while strictly serializing conflicting paths and preserving ordered preparation/submission) and an adaptive subagent concurrency pool driven by provider rate limits and memory watermarks rather than a fixed constant of 10.
- **Persistent Isolated Shell Workers:**
  - Maintain a lightweight persistent shell worker per active Session/worktree using unambiguous framing delimiters to exchange command input, cwd updates, stdout/stderr, and exit codes.
  - Route long-running, interactive, or high-risk commands to isolated child process groups automatically.
  - Preserve timeout, abort/cancellation, permission checks, and cleanup on Session close, worktree removal, or Host shutdown.

## Testing Decisions

- **Good-Test Standard:** Test observable external behavior, persistence semantics, security boundaries, and measurable latency/size invariants through public seams. Avoid brittle snapshots, sleeps, or assertions on private helper structure.
- **Primary Test Seams & Prior Art:**
  - **Local Host gRPC + SQLite seam:** Start a real Local Host over UDS against an isolated temporary SQLite database and drive requests via a real gRPC client (following existing `node-host` integration tests for workspace search, shell, history context, turn execution, turn control, and lease recovery, plus `bench:host-baseline`).
  - **Host Runtime module seam:** Exercise file-index encoding, invalidation, workspace file helpers, and sidecar lifecycle through existing `host-runtime` Vitest suites.
  - **Agent Runtime loop seam:** Exercise context budgets, compaction policies/tails, observation aging, tool DAG scheduling, adaptive subagent concurrency, and modularized runtime equivalence through existing `agent-runtime` Vitest suites (including concurrency regression tests).
  - **Desktop boundary & UI seam:** Exercise Main/Preload boundaries, streaming layout, chat link performance, and transcript virtualization through existing `desktop` Node test suites (no `verify:ui:*` unless explicitly requested).
- **Differential & Upgrade Verification:**
  - Maintain a reproducible benchmark and differential harness (Ticket 01) comparing legacy vs optimized outputs for JSON canonical hashing, SQLite query plans (`EXPLAIN QUERY PLAN`), `Glob`/`Grep` results and security filtering, shell exit/env semantics, and runtime module equivalence.
  - Include SQLite v21/v22 -> v23 in-place upgrade, restart, and mid-transaction recovery tests with synthetic fixtures.
  - Verify `pnpm check:architecture`, `pnpm check:type-escapes`, `pnpm check:agent-policy`, and relevant package typechecks/builds on every slice.

## Out of Scope

- Adding hardware resources or requiring cloud infrastructure.
- Breaking the physical floor of external cloud LLM single-turn decoding latency or network RTT (100x claims apply to local subsystems and parallelizable end-to-end throughput, not single serial LLM calls).
- Deleting, moving, or replacing the user's `python-host/host.sqlite` path or reintroducing any Python runtime/fallback.
- Weakening sandboxing, sensitive-path filtering, symlink containment, capability authorization, Execution Lease fencing, idempotency conflict rejection, or critical-event delivery guarantees.
- Running `git push`, opening PRs, merging into `main`, deploying, or calling real paid LLM APIs without explicit user authorization.
- Executing `verify:ui:*` E2E scripts unless explicitly requested.

## Further Notes

- All 12 tickets live under `.scratch/loom-100x-performance/issues/` with explicit dependency edges forming a parallelizable DAG.
- Baseline reference measurements (Apple M6 / 12 cores / 16 GiB RAM / Node v24.22.2) come from the read-only investigation report and are re-recorded reproducibly in Ticket 01 before modifying hot paths.
- Architecture hotspot ratchet limits in `docs/architecture/hotspots.json` must only stay flat or shrink; newly added TS/TSX modules stay under 800 LOC (targeting <500 LOC).
- **Dual-axis code-review closure (merge `3973abe` from `7b9925a`):** Closed all 13 standards and spec findings across the stack, including production wiring for `observation-aging` + strict CAS `ReadObservation`, `prompt-prefix-layout` wiring, `disposeSpeculativeCompaction` / `invalidateSpeculativeCompaction` lifecycle release, bounded global/per-session gRPC event subscription caps with idle ring LRU eviction, `bash-readonly-classifier` write/exec hardening, `shell-worker-pool` subshell isolation with synchronous `maxWorkers` clamping and abort propagation, and moving `host-protocol/scripts/generate-descriptor.mjs` onto its own `protobufjs` devDependency (removing reverse dependency). Also fixed sparse `session_seq` `around` pagination, loud missing-CAS errors, workspace search index concurrency/disposal, virtualizer `useLayoutEffect` resets, and `migrateDatabaseToV23` naming.
- **Known follow-ups from final desktop suite:** 4109/4138 desktop tests passed (3 skipped, 26 failed): 11 require the Electron binary; 2 in `agent-runtime-bundle-package.test.mjs` still assert pre-Ticket-07 `splitting: true` and `<1 MiB` `sidecar.js`; 13 static source-regex tests (`background-tasks`, `browser-preview-tool`, `chat-error-message`, `context-compaction`, `plugin-skills`, `rpc-lifecycle-contract`) still scan `runtime.ts` after Ticket 09 decomposition / assert pre-ADR-0352 inline-only wording.
