# ADR: Ordered preparation and path-level RWLock DAG tool scheduling

- Status: Accepted (amended 2026-12-30 for Ticket 11 path-level RWLock DAG scheduling)
- Date: 2026-10-12
- Related: ADR 0062, ADR 0342, ADR 0343

## Context

The runtime globally permits parallel execution but originally overrode every
tool except Task to sequential. An initial read-batch proposal relaxed only
`Read`/`Glob`/`Grep` and kept any mixed `Task`+read batch sequential as well as
every `Edit`/`Write`/`Bash` call sequential.

On multi-core local hardware, this coarse tool-name policy still serializes:
- Read-only `Task` delegates mixed with `Read`/`Glob`/`Grep`
- Disjoint-path `Edit`/`Write` operations (and disjoint `Edit` + `Read`)
- Statically classified read-only `Bash` commands alongside reads

Simply relaxing `executionMode` without hierarchical path locking is unsafe:
symlinks can alias the same underlying file, parent-directory operations can
overlap child files, and writable `Task` delegates can mutate workspace files
concurrently with same-batch parent reads.

## Decision

Use pi-agent-core's ordered preparation / concurrent execution /
ordered result submission contract (`executeToolCallsParallel`). Do not introduce
a second batch executor.

1. **Tool eligibility (`tool-execution-policy.ts`):**
   - `Read`, `Glob`, `Grep`, `Task`, `Edit`, `Write`, and `Bash` participate in
     parallel DAG scheduling subject to batch-level safety checks.
   - Unknown, plugin, mode-transition, and side-effecting meta tools default to
     `"sequential"`.
   - **Mixed `Task` + read/write batches:** If every `Task` call in the batch
     targets a known read-only delegate definition (no `Bash`/`Edit`/`Write`
     and no `inheritTools`), the batch runs concurrently. If any `Task` call in
     the batch is writable or resolves to an unknown definition, mixed
     `Task`+read/write batches fall back to `"sequential"` so ordered delegate
     completion boundaries remain intact (ADR 0342/0343).
   - **Static read-only `Bash` classification (`bash-readonly-classifier.ts`):**
     A batch containing `Bash` runs concurrently only when every `Bash` command
     is statically classified read-only (no redirections, command substitutions,
     mutating utilities, or mutating subcommands). Any mutating or ambiguous
     `Bash` command forces the batch to `"sequential"`.

2. **Hierarchical path-level RWLock (`PathMutex` in `path-lock.ts`):**
   - `Read` acquires a shared read lock; `Edit` and `Write` acquire an exclusive
     write lock.
   - Lock keys canonicalize symlinks via `realpathSync` (resolving the target or
     its nearest existing ancestor plus the remaining suffix) while preserving
     delegate worktree namespaces (`${worktreeKey}\0${path}`) and lexical
     normalization for non-existent paths.
   - **Parent-child / ancestor-descendant overlap:** Shared-read /
     exclusive-write exclusion applies not only to identical keys, but also
     when one lock key is an ancestor directory of another within the same
     namespace. Two disjoint paths never block each other.
   - **Call-order preservation:** Conflicting operations wait on earlier
     conflicting holders in arrival order, and failed predecessors never poison
     downstream waiters.

3. **Ordered preparation and submission:**
   - Keep parent file preflight after mode and extension checks in
     `beforeToolCall`, with a weak argument-identity map binding canonical
     parameters to the validated call.
   - Delegate preparation keeps its explicit prompt sink via
     `AsyncLocalStorage` so concurrent delegates never mutate parent prompt
     state.
   - `pi-agent-core` continues to commit finalized tool results to the
     transcript in deterministic source order.

## Consequences

- Independent `Read`/`Glob`/`Grep`, read-only `Task` delegates, disjoint-path
  `Edit`/`Write`, and statically verified read-only `Bash` commands execute
  concurrently without data races.
- Overlapping paths (including symlink aliases and parent-child pairs) serialize
  strictly in call order under shared-read / exclusive-write semantics.
- Writable `Task` delegates mixed with `Read`/`Glob`/`Grep` retain their
  pre-existing completion boundary so a same-batch read never observes a partial
  write.
- Unknown tools and mutating/ambiguous `Bash` commands stay sequential.
- Existing Host permission gates, Execution Lease fencing, idempotency, and
  source-order result submission (ADR 0342/0343) are unchanged.
- Existing running file RPCs drain on Stop; finer cancellation and Host-owned
  file resource leases belong to separate changes.

## Alternatives

- Parallelize execute while retaining prompt updates there: completion order
  would select sibling rules and delegates would still overwrite parent state.
- Serialize all reads behind a prompt mutex: would preserve the bottleneck.
- Fork pi's batch executor: duplicates an already-supported contract.
- Trust dynamic runtime classification alone for `Bash`: introduces risk of
  misclassifying shell pipelines/substitutions; conservative static allowlist
  keeps unknown commands sequential.
