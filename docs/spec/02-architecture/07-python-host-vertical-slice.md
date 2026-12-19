# Python Host capability migration slice

- Status: Python Host is the default local Host on supported macOS/Linux desktop, with opt-in Node Host (`apps/node-host`, ADR 0349) sharing the same contract
- Date: 2026-11-03
- Decisions: ADRs [0338](../../adr/0338-python-host-internal-control-plane.md)
  through [0349](../../adr/0349-node-local-host-utility-process.md)
- Contract: `packages/host-protocol/proto/agent_host/v1/host.proto`

## Ownership and compatibility

The macOS/Linux desktop starts the Python Host and Node Agent Runtime. The local
Windows desktop path is unsupported; the Python Host is shipped only for the
supported macOS/Linux Desktop path.
The active Local Host owns its SQLite database and opens only
`python-host/host.sqlite` (Python Host by default; opt-in Node Host via
`LOOM_HOST_LAUNCHER=node` per ADR 0349). Supported schemas upgrade in place to v21
(v20 added nullable `providers.owner_plugin_id` and its partial index so
plugin-declared providers materialize as plugin-owned rows per ADR 0259; v19
added and backfilled `turn_messages.search_text`, and v18 retired the old
import bookkeeping). A data-root `pi.sqlite`, its transcripts, and legacy
secret files are ignored and left untouched. Unknown schema versions,
databases with unrelated tables, and v21 databases with residual retired
migration metadata are rejected before schema writes. The SQLite schema version
is independent of gRPC negotiation (v1) and the shared application protocol (v11).

Electron Main is the sole direct production client in the target architecture.
The development Node runner uses the same client and scenario for diagnostics;
it is not an additional privileged product entry. The Python runtime and
generated Protobuf modules require Python 3.10+, grpcio 1.81.1+, and Protobuf
6.33.5+. `uv.lock` fixes runtime resolution and grpcio-tools 1.81.1 fixes code
generation.

## Project groups and workspace scope

Schema version 2 adds `project_groups`, `project_group_roots`, and
`project_group_settings` to the Python database. Opening an existing version 1
database creates one stable single-root group per distinct Session
`project_root`, preserving the canonical path and Session rows; the migration
does not import retired Rust data or require an empty store. Group ids remain
stable across Host restart. Root rows are ordered, position zero is always the
primary root, and settings preserve the supported shared instructions and
structured memory contract.

The Python control plane exposes the corresponding `ListProjectGroups`,
`CreateProjectGroup`, `UpdateProjectGroup`, `RenameProjectGroup`, memory,
instructions, context, and `ReplaceProjectGroupSessionRoots` RPCs. The trusted
Electron Main client maps these messages to the existing project-group shape.
Creation accepts only existing
directories. Updating may retain an already-owned missing root so an unmounted
project can be repaired, but a new root must exist and a root cannot belong to
another group. Removing the primary requires an explicit retained primary;
removing a root still referenced by any Session is rejected. Unused removed
roots remain in `detachedPaths` as suppressed history and disappear from that
list if re-added.

Project-group edits do not rewrite Session `project_root` or its Capability
Grants. Read authorization continues to compare the authenticated Session's
canonical root, so adding a group root cannot silently widen an old grant or
move an active operation to another project. Host archive/restore is not
introduced: the existing renderer-local archive/restore presentation remains
unchanged. Electron Main now routes local project-group CRUD, memory,
instructions, and context through the Python Host after Python Host startup.
Main installs the project-group route only after Python Host starts. A startup
failure leaves the capability unavailable and clears the workspace snapshot
until the Host lifecycle recovers it. There is no Rust import, ownership marker,
or local fallback path. The Python runtime is the only local macOS/Linux desktop
entry.

The gRPC boundary explicitly maps desktop `createdAt`, `updatedAt` and
`lastOpenedAt` milliseconds to protobuf `createdAtMs`, `updatedAtMs` and
`lastOpenedAtMs`. List/create/update/rename responses map them back before
reaching the existing desktop IPC contract.

The Python project-group Session-root table is a replaceable snapshot. Main
refreshes it through the Python Host before each local group-root update, so
Sessions created, moved, or deleted after startup cannot bypass or permanently
block detach protection. `ReplaceProjectGroupSessionRoots` atomically replaces
the snapshot; its payload is bounded to 8 MiB and the gRPC receive limit is
larger than that bound so the Store can reject oversized snapshots.

## Local trust and lifecycle

The launcher generates a fresh 256-bit random token for each Host process,
passes it once through private stdin, and retains it only in the trusted
client's memory. All unary and streaming RPCs authenticate `x-pi-host-token`
metadata. Missing, incorrect or duplicate credentials return `UNAUTHENTICATED`.
Handshake requires protocol version 1 and Principal `electron-main`.
Before exposing the Host client, Main checks for both `turn.durable-prompt`
and `sessions.history-window`. A Host missing either capability is stopped;
use the Python Host shipped with the desktop or a matching override. Existing
Host clients can still use the version 1 handshake and omit the additive fields.
Extensions must not receive this bootstrap credential. Handshake itself
neither grants a Capability nor serves as caller authentication.

Unix sockets on macOS/Linux require an absolute path and are set to mode `0600`.
Both the socket directory and database parent must belong to the current user
and deny group/other access; new directories use `0700`, and public existing
directories are rejected before opening SQLite. This also protects SQLite
journals and cached file contents. Nonblocking advisory locks protect both
the endpoint and database; live sockets, symlinks and non-socket files are never
replaced. Refused stale sockets can be reclaimed. Shutdown stops gRPC, closes
SQLite, removes only the owned socket, and releases locks even if server stop
is cancelled. Clients bound unary waits and explicitly own/cancel streams.
The Electron development runner owns an isolated process group, escalates
timeout/interruption from SIGTERM to SIGKILL, waits for the group to terminate,
and removes its temporary profile and fixture state.

This boundary does not sandbox arbitrary native code running as the same OS
user. The local Windows desktop path is explicitly unsupported.

## Session and Read

The Host creates and retrieves durable Sessions. Project roots must resolve to
existing directories; the stored root is canonical. Titles have a 256-character
limit. A Session-scoped `read` / `workspace.read` grant must match that root and
does not authorize another Session.

`CreateSession` and `GrantCapability` accept an additive `idempotency_key`.
Omitted or empty keys preserve legacy behavior (each accepted request creates
a new identity). Nonempty keys contain at most 256 characters and remain opaque;
whitespace is not stripped. Retrying a committed command returns its original
identity, fields, and timestamps, including concurrent retries and retries after
Host restart. Retrying grant issuance does not issue a new approval or change
the current permission state.

Creation commands share a Host-wide key namespace, separate from the existing
Session-scoped Read keys. Request identity includes the operation and canonical
project root, plus the effective title (`""` becomes `Untitled session`) for
Session creation, or the intended Session, capability, and capability class for
grant issuance. Canonical aliases of a project are equivalent; title whitespace
and capability names retain their exact meaning. Reusing a command key for a
different operation, project, Session, or payload returns
`ALREADY_EXISTS` / `IDEMPOTENCY_CONFLICT`. Invalid requests do not reserve keys.

An immediate SQLite transaction serializes command admission, state creation,
lifecycle event, and cached result. Persistence failure rolls them all back;
there is no successful partial command. The `idempotency`
table stores command results under the empty `session_id` scope
(generated Session IDs are nonempty); no migration or second cache is needed.
Authentication still precedes every retry lookup.

`ExecuteTool` accepts the bounded workspace tools in this slice: `Read` and
the Agent-root-only `Write`. A Turn-bound call must also present the Session,
optional Task, Runtime Generation, owner, and current lease token. Each tool
requires a ToolCall ID, idempotency key and validated arguments. IDs and keys
contain 1 to 256 characters.
`maxBytes` is an integer (not boolean) from 1 to 1,048,576, default 1,048,576.
The Host reads at most `maxBytes + 1` and retains SHA-256 of the returned
bytes. UTF-8 text up to 65,536 bytes stays inline. Larger or binary results
use an immutable Artifact; the tool result retains bounded identity metadata
and Main retrieves at most 8,192 bytes for its initial preview. The Host never
opens special files as ordinary text.

Canonical containment checks reject traversal and out-of-project symlinks.
Opening each canonical component relative to an anchored directory descriptor
with `O_NOFOLLOW` also rejects directory or file symlinks swapped in after
validation.

Read idempotency is scoped by Session and includes ToolCall identity, tool and
arguments. The same request returns the committed original result, including
after restart or fixture changes; a conflicting request returns
`ALREADY_EXISTS` / `IDEMPOTENCY_CONFLICT`. A serialized SQLite transaction
commits the result and success event together. Read and Write capability
revocation is serialized with admission; an already admitted operation may
finish, while later admissions are denied.

`Write` uses a distinct `workspace.write` grant and is only admitted for the
root Agent Turn, never a delegated Task. Main asks for the existing permission
card with high risk and remains the only gRPC client. Python commits a
Session-scoped idempotency reservation and redacted audit record before the
filesystem mutation. Atomic replacement revalidates anchored parent and
target identities and rejects traversal, symlink/hardlink/special-file,
`.git`, credential-like, and Host-state paths. A pre-mutation failure is
reported as failed; a response-loss or post-mutation uncertainty is committed
as `TOOL_UNKNOWN_OUTCOME` and is never blindly replayed. The durable result is
recovered through Snapshot after reload or Host restart. Normal installed
startup remains unchanged.

### Ticket 13: Glob and Grep search

`ExecuteTool` also accepts `Glob` and `Grep` through the existing
`workspace.read` capability. Main remains the only gRPC client; Renderer reaches
these tools through the existing Preload and Agent IPC path. Search requests carry
the same Session, Runtime Principal, Turn/Task lease and runtime-generation
checks as `Read`, and their committed results are recovered by idempotency key
after response loss, reload, capability revocation or Host restart.

Unscoped searches apply the shipped default ignores, `.pi-desktopignore`, the
user global ignore file, the sensitive-file denylist, and newest-mtime ordering.
An explicit in-workspace `path` is canonicalized and opts into ignored trees but
never lifts the sensitive-file or symlink-escape checks. `Glob` returns files;
`Grep` supports `content`, `filesWithMatches`, and `count` plus `include`,
case-insensitive matching and bounded `headLimit`. Both tools enforce bounded
candidate files, content bytes, lines, line length, result payload and runtime,
report `truncated`/`notice`, skip binary files, and commit redacted audit events.
Cancellation is propagated through Main and gRPC into the Host search loop;
partial searches do not become successful idempotent results.

## Event recovery and bounds

### Immutable Read Artifacts

Artifacts live in the owner-only `artifacts/` directory beside the separate
Python database, never in project roots. SQLite records the opaque identity,
owning Session/Main Principal, originating ToolCall, byte size, SHA-256 and
media type. The existing 1 MiB Read limit still applies. An identical Read
retry returns the original Artifact identity even if the source changes.

`ReadArtifact` validates the authenticated Main Principal and owning Session
on every request. Offset is nonnegative and length is 1 to 65,536 bytes.
Retrieval opens the fixed identity without following symlinks and validates
the complete bounded snapshot's type, size and hash before returning a range.
Unauthorized, missing or corrupted results fail closed. Cancelled retrieval
does not alter the snapshot. Reload/restart recovery uses the identity stored
in the durable tool transcript, and Renderer retrieves only through existing
preload/Main IPC. Its tool consumer displays bounded chunks and errors.
RPC cancellation explicitly signals the filesystem worker; retrieval stops at
the next chunk boundary. Interrupted Artifact creation removes incomplete output
and rolls back metadata and the Read result, allowing an identical-key retry.

Committed Artifacts have the lifetime of their owning Session. This slice
has no Session deletion or independent Artifact garbage collection API.
Host startup removes only its named incomplete temporary files and published
Artifact files without a committed metadata row (crash/rollback recovery);
unrelated files are preserved. Schema 7 adds metadata without rewriting
existing Sessions, Turn transcripts, grants or project records.

### Subscription recovery

Events have stable IDs and global monotonic revisions; Session-filtered streams
may therefore contain gaps. Snapshot atomically returns the Session, a pinned
`event_revision`, and that Session's events after the caller's revision. Pages
contain at most 256 events. `has_more` and `next_revision` continue a catch-up
page, while an optional `snapshot_revision` pins every subsequent page to the
same committed watermark. Negative, future, or moving-watermark revisions
return `INVALID_ARGUMENT`; committed events are never silently skipped.

Subscriptions are admitted within a Host-wide limit of 16 and a per-Session
limit of 4. Each poll returns at most 128 events, and a client may have at most
512 unconsumed Session events before the stream terminates with
`RESOURCE_EXHAUSTED` and directs the client to paginated Snapshot recovery.
Each event payload is limited to 4 KiB and each write has a one-second bound.
Cancellation releases the admission slot. Permission and terminal events are
durable in the retained event table, so a slow or disconnected client cannot
hide them or block unrelated Sessions; transient progress may be dropped by
later slices without changing this recovery contract.

This is not yet a full state projection or a retained-history compaction
protocol. Full structured security
audit coverage must be completed before replacing the existing Host. The first
Read capability now supports authenticated,
Session/project-scoped revocation. Revocation is idempotent, survives restart,
and is serialized with Read admission and result commit: an admitted Read
finishes before a concurrent revoke, while later admissions are denied.
Identical committed retries remain readable from the idempotency record after
revocation. Grant, revoke, and Read decisions are durable bounded events with
Principal, scope, capability, decision, safe argument hashes, and outcome;
raw contents, paths, credentials, full arguments, and error text are excluded.

## Ticket 08: renderer Read Turn

An isolated desktop entry injects `PythonReadTurn` into the production Session
and Agent IPC registrars. The production sandboxed Preload, event channel
`IPC.event.agentMessage`, event store, transcript, permission card and i18n are
reused. Renderer communicates only through its existing IPC API. Normal
installed startup does not construct this service.

The supported path is project-bound Session create/list/get, a text-only root
prompt, Runtime-requested Read, explicit deny/allow-once/allow-session, abort,
status and pending-interactive recovery. Additive `ListSessions` returns
metadata and durable message counts without fetching transcripts. Attachments,
transcript replacement, regeneration and voice input are rejected at this entry.
Queue dispatch and other tools remain outside this slice.

Python Snapshot atomically includes committed transcript, Turn states and the
pinned event watermark. Messages are ordered by Turn creation and per-Turn
sequence, never by random Turn ID. Windowed renderer Session reads instead
use a Host-projected `GetSession` response with only the selected display page
and active Turn metadata, not the full Snapshot. Only the newest bounded read
can also return a separate Main-owned `liveMessages` tail. The durably
admitted user message never occupies that tail. The Renderer uses the tail's
Turn and stream position for session hydration, not historical paging, and
applies only newer events to the restored stream. It keeps complete cached
replies when the durable display projection is capped. Main validates pending approvals against the Host's running Turn.
Renderer permission state cannot issue a grant by itself. Read still
passes the Python capability, scope, lease and cancellation gates. A revoked
session grant is not silently recreated by Main.

Main waits for Runtime `agent_end` after cancellation, preserving final
assistant/tool messages and usage, before committing the cancelled result.
Physical request usage is aggregated with the existing operation-identity
ledger, so tool-selection and follow-up requests are counted once each,
including usage recorded before cancellation or a later Provider failure.
The terminal assistant's additive `turnUsage` field carries that ledger through
Snapshot transcript recovery. Per-request `usage` remains unchanged for context
occupancy and throughput; transcript summaries union operation identities rather
than adding an earlier visible request to its aggregate again. Legacy transcripts
without `turnUsage` retain their per-message usage behavior.
Lease operations are serialized because renew/reconnect rotate the token.
Lease renewal is scheduled from the actual expiry deadline; no fixed sleep
decides completion. Main publishes renderer completion only after Python
commits the final result. Runtime transport failure produces a durable failed
Turn while Python remains reachable. When Python is disconnected, IPC fails
closed; a restarted Host fences the unfinished Turn as interrupted. Main
recreation discards transient approvals and cannot adopt an interrupted Turn.
Committed history is recovered from Python; uncommitted stream deltas are not
promised across a Main or Host process restart.

The isolated window maps an explicit permission denial to denied, an ordinary
tool error (such as an approved missing-file Read) to failed, and Host `error`
to failed. Error codes and denial flags survive in durable tool result details.
It also presents running,
cancelled, completed and interrupted states. These are projections of Host
state and tool results, not additional persisted Turn states.

Validation uses `node scripts/e2e-python-read-turn.mjs` with real Electron,
Preload, Main IPC, Node Agent Runtime and Python gRPC/SQLite. Only the Provider
is a loopback SSE fixture. The scenario covers pending-permission reload,
denial, approved Read and durable tool fields/aggregate usage, approved missing-file
failure, cancellation while waiting
and streaming, provider failure, grant revocation, Runtime disposal, Host
disconnect/restart, and stale approval rejection. This does not validate real
providers, the full product shell, packaged startup, or Windows transport.

Design lookup: the local Durable Agent Run Projection pattern informed the
terminal-authority and stable identity checks. This slice keeps the existing
Python SQLite Snapshot as its sole durable projection; it adds no second
journal or projection framework. Evidence is the chronology/Snapshot tests
and the reload/restart Electron scenarios.

## Ticket 04: no-tool root Turn

Electron Main may now use the existing `AgentSidecar` and Node Agent Runtime
with the Python Host client as its only direct Host connection. A root Turn is
admitted with a Session, Runtime Generation, owner and bounded lease. For a
renderer text prompt, `BeginTurn` atomically persists the validated user row
with the Turn before Main publishes acceptance or dispatches the prompt to the
sidecar. The same identity and timestamp survive restart and terminal retry;
the Host excludes that row from the Runtime's hydration response before gRPC
serialization. It remains in persisted and public history.
Callers that omit the optional prompt fields retain the original admission
behavior. Main stages Runtime transcript callbacks in memory while model deltas continue over
the Runtime-to-desktop event path; the Runtime never opens gRPC or SQLite.

For this ticket, the sidecar bridge exposes no system tools: `tools.execute`
fails closed and no Read or Shell permission is granted. At terminal state,
Main submits one Turn Result Proposal. The Python Host validates the lease and
ownership, then atomically commits the transcript, usage, notification and
terminal Turn event. An identical retry returns the original result; a changed
proposal is rejected. The local OpenAI-compatible SSE fixture covers a normal
no-tool response and a deterministic provider failure. A separate environment
flag injects one Host commit failure so the exact proposal can be retried
without a model-controlled fault trigger or a real Provider call.

Lease renewal, Runtime generation restart fencing and reconnect adoption are
implemented by the Python Host and covered by the Python Host process tests.

## Ticket 05: lease renewal and restart fencing

Each running Turn has a generation-bound, time-bounded lease scoped to its
Session, optional Task, Runtime Generation, owner, and opaque lease token.
Renewal and explicit reconnect are authenticated Host RPCs relayed by Electron
Main; the Runtime never connects to the Host directly. Both operations require
the current durable owner and rotate the lease token, so an old token cannot
renew, reconnect, execute a ToolCall, or commit a result. Reconnect is not an
adoption mechanism: it cannot revive an interrupted Turn after Host restart.
Main renews while draining the Runtime and its Tasks, then stops renewal and
waits for any in-flight rotation before submitting terminal results. Workspace
ToolCall replies do not block renewal. If `ExecuteTool` rejects a Turn or Task
lease before execution, Main may retry once with the same ToolCall and
idempotency key, but only after observing a new token for the same running
lease and only while the call is still active. Main reuses the existing
approval and does not retry cancellation, expired leases, or unknown outcomes.

The compatibility session.beginTurn path used by approved plan execution
and legacy Desktop callers is also leased. The Host Bridge keeps its existing
{ turnId } caller response, renews the internal admission while the Turn is
active, then stops renewal and waits for any in-flight rotation before
forwarding session.endTurn. Host exit clears its renewal timers; an expired
Turn remains interrupted and cannot be completed by a late compatibility
settlement.

When a lease expires, the Host records `interrupted` with `lease_expired`.
When the Host opens an existing database, every still-running Turn is durably
fenced as `interrupted` with `host_restart` and a terminal `turn.interrupted`
event. Starting a Turn with a different Runtime Generation fences the previous
running Turn as `interrupted` with `runtime_replaced`; it does not transfer
ownership. Snapshot includes the durable Turn projection so Main can
distinguish running, interrupted, and completed work, while GetTurn and event
replay expose the same terminal state after recovery.

The opt-in Node Local Host implements the same renewal and reconnect RPCs,
30-second lease duration, token rotation, and interruption reasons over the
unchanged gRPC v1 / SQLite v21 contracts. Renewal and reconnect commit expiry
fencing before returning `LEASE_EXPIRED`; an event-write failure rolls back
the corresponding rotation or interruption. Existing queued Turns remain
dormant when either Host opens the database.

## Ticket 06: queued Turns and cancellation

Each Session has at most one active root Turn and at most eight additional
queued root Turns. `BeginTurn` preserves the direct-start path but refuses to
bypass an existing queue. `EnqueueTurn` durably admits a `queued` Turn without
an active lease; queued Turns are ordered by creation time and id, expose a
one-based queue position, and do not start until an explicit `StartNextTurn`
request. A pinned `turn_id` confirms the FIFO head; if it names a later queued
Turn, the Host rejects it with `TURN_NOT_NEXT` instead of skipping the queue.
Admission, dispatch, and cancellation
commands use the existing durable idempotency namespace, so response loss and
retries return the original result or reject a changed request identity.

Cancelling a queued Turn commits it directly as `cancelled` and it is never
dispatched. Cancelling a running Turn first commits `cancellation_requested`
and returns the current lease to the Runtime path. Electron Main then asks the
owning sidecar Runtime to abort the matching Turn if it was already dispatched
and is still open. If cancellation wins before dispatch, Main skips the prompt
and settles the Turn as cancelled without waiting for ongoing tool discovery.
Main serializes dispatch, cancellation, token rotation, and Task and Turn
settlement in the same control queue. Runtime drain and tool completion are awaited outside
that queue so long tools do not starve renewal and reverse RPCs can finish. While cancellation
is requested, a normal `completed` or `error` proposal is fenced with
`TURN_CANCELLED`; the owning Runtime must submit a `cancelled` proposal to
record the terminal transcript and `turn.cancelled` event. A cancellation
proposal is admissible after the lease deadline only when the durable row is
already `cancellation_requested`, so an unrequested expired Runtime cannot
bypass lease fencing. Session, Runtime Generation, owner, and lease checks
still apply, and a stale Runtime cannot redirect the request or commit a
successful result.

When that cancelled result arrives, the Host atomically marks any child Tasks
that already accepted the parent cancellation request as `cancelled` and emits
their terminal events with the parent Turn result. A child still in `running`
continues to block parent settlement. The legacy `session.endTurn` path also
checks a running Turn's persisted lease deadline; an expired Turn is durably
interrupted and cannot produce a late completion or notification.

Host restart fences `running` and `cancellation_requested` Turns as
`interrupted`, while `queued` Turns remain dormant. The Host never replays a
queued or interrupted Turn automatically; Main must explicitly dispatch the
next queued request after recovery. Queue, cancellation, terminal result, and
restart transitions are covered by durable events and Snapshot/GetTurn state.

## Ticket 07: Runtime Read ToolCall

The Python Host turn bridge exposes only the bounded `Read` tool. A Runtime
ToolCall must match the Main-owned admitted Session and Turn; Main supplies the
admission's lease fields and the fixed logical Principal `agent-runtime` to the
Host. Runtime-provided Session, owner, lease, or Principal values never grant
authority. Non-turn compatibility reads remain Main-owned and use
`electron-main` for audit attribution.

The Host records the logical Principal in the bounded Read audit payload and
keeps Read idempotency scoped by Session and ToolCall. Permission denial,
revocation, stale ownership, invalid paths, and lease failures are returned as
Runtime-consumable tool errors without opening a second filesystem path in
Electron Main or the Runtime. Approved reads return bounded text, truncation,
and the content digest. The deterministic SSE fixture covers denied Read,
grant, successful Read, revocation, stale-owner rejection, and terminal Turn
completion. Python Host is the sole local Host on supported desktop platforms.

## Acceptance

Run from the request worktree using the provisioned dependencies:

```sh
uv run --locked --directory apps/python-host pytest -q
pnpm --filter @pi-desktop/desktop typecheck
pnpm test:e2e:python-host
pnpm test:e2e:python-host-electron
PI_PYTHON_HOST_PYTHON=/path/to/provisioned/python node scripts/e2e-python-host-project.mjs
```

Both process scenarios create a fixture project, discard the first Session
and grant responses to model response loss, recover their original identities
through concurrent retries, and reject changed command identities. They deny
an ungranted Read, grant scope, Read, retry concurrently, reject conflict, receive and cancel
events, restart the Host, reject the previous token, and recover persistent
state (including command results) and event delivery. Python boundary tests also
force a symlink swap, inject SQLite event/cache failures to prove command
rollback, verify simultaneous admission over separate SQLite connections,
preserve incompatible databases, and exercise
socket collision, stale socket reclamation and cancelled shutdown.
The same process scenarios also run a no-tool root Turn through Main and the
existing Runtime against a local SSE fixture, assert Runtime model deltas,
inject one Host commit failure and retry the exact proposal, and verify a
provider failure produces a durable failed Turn without granting Read or Shell.
They then drive a real Runtime Read ToolCall through Main and Python gRPC,
assert the fixed `agent-runtime` audit Principal, deny before grant, succeed
after grant, revoke the grant, and reject a stale owner.
The Ticket 05 lease scenario renews a controlled Turn, verifies token rotation,
rejects late ToolCalls and result proposals, explicitly reconnects through Main,
restarts the real Host against the same SQLite database, verifies interrupted
Snapshot/GetTurn/event state, and starts a replacement-generation Turn without
adopting the old one.
The Node command also runs a timeout regression with a real authenticated
Python Host and a parent that ignores SIGTERM; both the child process and the
temporary profile must be gone when the runner returns.
An early-exiting parent with a TERM-resistant descendant also exercises repeated
interruptions during cleanup; handlers remain installed through group termination
and profile removal.

The permission/recovery checks prove the isolated capability path. The project
group command additionally runs the real ProjectsPage through a temporary
Electron BrowserWindow, preload, Main adapter, and Python Host, and verifies
create/edit/reopen, invalid roots, root scope rejection, and Host restart.
These checks do not prove normal Python startup selection, the full production
session runtime, installer packaging, or Windows support.
