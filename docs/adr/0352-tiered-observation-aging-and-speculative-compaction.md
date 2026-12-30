# ADR 0352: Tiered observation aging, speculative background pre-compaction, and stable prompt prefixes

- Status: Accepted
- Date: 2026-12-30
- Deciders: Loom core
- Amends: ADR 0064 (inline-only compaction) / ADR 0061 (background pre-compaction)

## Context

ADR 0064 replaced ADR 0061's background pre-compaction with strictly inline
compaction at `floor(hardLimit * 0.9)`. That preserved Codex parity and
guaranteed visibility, but in long local coding sessions it introduced three
avoidable performance bottlenecks:

1. **Synchronous turn stalls at 90% budget.** Waiting until the request hits
   90% of `hardLimit` before issuing a summary request freezes the active turn
   for tens of seconds while the user waits.
2. **Verbatim retention of stale large tool outputs.** Multi-KB `Read`, `Grep`,
   and `Bash` outputs stay verbatim in working context across many subsequent
   turns until compaction discards them, inflating token usage and forcing
   earlier compactions.
3. **Volatile metadata breaking Prompt Cache prefixes.** Appending dynamic
   per-turn reminders or changing metadata inline without a strict cacheable
   boundary degrades provider Prompt Cache hit rates.

## Decision

Amend ADR 0064 clause 1 ("Inline only") while keeping ADR 0030's non-negotiable
`hardLimit` safety guard, ADR 0049's retained-tail recovery, and ADR 0064's
compaction lifecycle visibility (`compaction_start`, `compaction_end`, and
durable `mark` records):

1. **Tiered observation aging (`observation-aging.ts`).** Large tool outputs
   older than `OBSERVATION_AGING_DEFAULT_TURN_THRESHOLD` (4) user turns and at
   least `OBSERVATION_AGING_DEFAULT_MIN_CHARS` (2,000) characters are folded
   into compact resumable handles containing: tool name, optional path, SHA-256
   content hash, original character count, bounded structural summary, and a
   CAS/Artifact reread reference. Original full content remains losslessly
   retrievable through the observation store when requested. Recent outputs,
   small outputs, and already-aged messages are left untouched.
2. **70% speculative background pre-compaction with 90% O(1) atomic swap
   (`speculative-compaction.ts`, `context-budget.ts`).** When estimated context
   usage enters `[floor(hardLimit * 0.7), floor(hardLimit * 0.9))`, the runtime
   schedules an isolated, abortable background checkpoint build that produces an
   immutable candidate without mutating `activeCompaction`, setting
   `compactionInProgress`, or emitting user-facing compaction events. At 90%,
   `tryConsumeCandidate()` performs an O(1) synchronous pointer swap (<5 ms) if
   session ID, cache context revision, active checkpoint ID, anchor message
   presence, and `hardLimit` still match. Any mismatch, cancellation, session
   switch, disposal, or background error safely discards the candidate and falls
   back to the existing synchronous inline compaction path.
3. **Non-negotiable hard limit and lifecycle visibility.** `hardLimit` remains
   the fail-closed request guard: no provider request is issued at or above it.
   Installing a swapped candidate still persists through
   `session.appendCompaction` and emits `compaction_end` with its `mark` so
   compaction history remains auditable.
4. **Cache-friendly stable prompt prefix (`prompt-prefix-layout.ts`).** System
   instructions, tool activation, skills, and static project context stay in a
   byte-identical stable prefix across turns. Volatile turn-scoped metadata
   (such as timestamps and `context_budget` reminders) is placed strictly after
   `PROMPT_CACHE_BOUNDARY_MARKER` (`<!-- loom:volatile-context -->`), and
   `orderSystemSectionNames()` places volatile sections last.

## Consequences

- Sessions that grow steadily from 70% to 90% avoid synchronous summary latency
  at the 90% turn boundary by swapping an already-built immutable checkpoint.
- Context density improves across long sessions without permanent information
  loss because aged tool outputs carry a SHA-256 hash and resumable CAS/Artifact
  reference.
- Prompt Cache hit rates improve when volatile reminders change between turns
  because the leading system prefix remains byte-identical.
- Background work incurs occasional wasted summary requests when a session
  switches, cancels, or never reaches 90%, bounded to one in-flight request per
  `(sessionId, revision, activeCheckpointId)` key.
- All hard-limit safety invariants and manual `/compact` fail-fast semantics
  remain unchanged.

## References

- `docs/adr/0061-imperceptible-background-context-compaction.md`
- `docs/adr/0064-codex-parity-context-compaction.md`
- `packages/agent-runtime/src/context-budget.ts`
- `packages/agent-runtime/src/observation-aging.ts`
- `packages/agent-runtime/src/speculative-compaction.ts`
- `packages/agent-runtime/src/prompt-prefix-layout.ts`
- `packages/agent-runtime/src/runtime-compaction-coordinator.ts`
