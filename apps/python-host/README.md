# Python Host

This package is the first Python Host vertical slice. It owns its SQLite
database and exposes the local Protobuf/gRPC control plane over a Unix domain
socket on macOS/Linux. The existing Rust Host remains the default desktop Host
for capabilities that have not migrated; Electron Main routes Project Groups
to Python after startup import, while remote project groups remain Rust-owned.

## Development

From the repository root:

```sh
uv sync --locked --project apps/python-host --group dev
uv run --locked --directory apps/python-host pytest -q
pnpm test:e2e:python-host
pnpm test:e2e:python-host-electron
node scripts/e2e-python-host-project.mjs
node scripts/e2e-python-read-turn.mjs
```

The generated modules under `agent_host/v1/` are produced from the shared proto
source by `scripts/generate_proto.py` and are checked in so a runtime does not
need `protoc`.

Python 3.10+ is required. The runtime dependencies match the checked-in
generator's minimum versions; `uv.lock` and the generated modules are source
artifacts. Regenerate from the package directory:

```sh
uv run --locked python scripts/generate_proto.py
```

The launcher starts `.venv/bin/python -m pi_host.server --socket <absolute-path>
--db <separate-database>` and writes a fresh 64-character hex token followed by
a newline to the child's private stdin pipe. Every RPC requires that token in
`x-pi-host-token` metadata. It is never passed in argv, an environment variable,
or a file. The launcher binds it exclusively to the trusted `electron-main`
Principal; the handshake rejects other Principal declarations.

The Unix socket is mode `0600`. Both its runtime directory and the database's
parent directory must be owner-only; public directories are rejected before
SQLite is opened. Socket and database locks prevent a second Host from replacing
a live endpoint or owning the same database. SIGTERM/SIGINT and cancellation stop
the server, close SQLite, remove the owned socket, and release locks. Lock files
remain for safe reuse. The Electron test runner owns its process group and
temporary profile, terminates child Hosts on timeout/interruption, and waits for
termination before completing cleanup.

Read grants can be revoked by their authenticated owning Session and canonical
project root. Revocation is idempotent and durable. The store serializes grant
admission, bounded file I/O, result commit, audit commit, and revocation: an
already admitted Read finishes before a concurrent revoke commits, while later
admissions are denied. Identical committed Read retries still return their
cached result after revocation and restart. Security decisions are retained as
bounded redacted events containing the authenticated Principal, scoped Session,
capability, decision, safe argument hashes, and outcome; file contents, raw
paths, credentials, full arguments, and error text are not retained.

This is an incremental development entry, not an OS sandbox against arbitrary
same-user native code. Named Pipe transport, untrusted extension identities,
and full product migration remain future slices. Packaged builds still need a
supported Python runtime before enabling this capability outside development.

Session creation and Read grants accept optional idempotency keys (up to 256
characters). Retain the key across response loss or Host restart to recover the
original result. These commands share a Host-wide key namespace: changing the
operation, intended Session, canonical project, effective title, or capability
returns `ALREADY_EXISTS` / `IDEMPOTENCY_CONFLICT`. Omitted or empty keys retain
legacy creation behavior. Command state, lifecycle event, and retry result
commit together in the current schema version 9 database, which migrates existing
version 1 databases without assuming an empty store. See the
[slice specification](../../docs/spec/02-architecture/07-python-host-vertical-slice.md).

Project groups are Python Host-owned records with a stable id, display name,
ordered roots, a primary root kept first, renderer-compatible timestamps and
group settings for instructions and memory. Version 1 Session roots migrate to
stable single-root groups. New roots must be existing directories; roots
already owned by a group may remain missing so an unmounted project can be
healed. A root used by a Session cannot be detached, and detached unused roots
remain suppressed in the group's history. Session `project_root` and Read
authorization stay unchanged when a group is edited, so changing group roots
cannot widen an existing grant or move an active operation. The isolated
Electron harness exercises the real ProjectsPage through preload and Main,
with temporary roots, Host restart, and Main/Host connection markers.
Non-legacy local project groups in the normal development desktop use the same
Python route after migration; legacy local groups and remote groups continue to
use Rust for compatibility. Main refreshes the Python Session-root snapshot
before each local group-root update, and migration payloads are bounded to 8 MiB.
Main persists ownership intent before import; this marker or a preexisting
Python database prevents stale Rust fallback across a cold Main restart.
Desktop timestamps are converted explicitly to and from protobuf millisecond
fields for import and all project-group responses.

Running Turns use a Session/optional Task/Runtime Generation/owner scoped
lease. Electron Main is the only relay for renewal and explicit reconnect;
the Runtime has no Host connection. Renewal and reconnect rotate the opaque
lease token. Expiry, Host restart, and Runtime replacement fence the old Turn
as `interrupted` and emit a terminal `turn.interrupted` event. Snapshot and
GetTurn expose the durable state for recovery, but a new Runtime cannot adopt
an interrupted Turn automatically.

The Turn control plane also supports bounded root queues through `EnqueueTurn`,
`StartNextTurn`, and `CancelTurn`. Each Session has one active root Turn and up
to eight queued Turns. Queue admission is FIFO and explicit dispatch is
required; `BeginTurn` does not bypass pending queued work. Queued cancellation
is terminal and never dispatches. Active cancellation enters
`cancellation_requested`, fences ordinary completion, and requires the Runtime
to commit a `cancelled` result. Queue and cancellation commands are
idempotent, and Host restart leaves queued Turns dormant while fencing active
Turns as `interrupted`.

Ticket 08 adds an isolated Read Turn desktop window. It bundles the production
Preload, registers the existing Session and Agent IPC handlers in Main, and
uses the production transcript, permission card, i18n, and event store.
`PythonReadTurn` is an explicitly injected Main service; installed startup does
not enable it. Session create/list/get, prompt, abort, status, permission
resolution and pending-interactive recovery use Python gRPC through Main.
The Provider is a deterministic loopback SSE fixture with no real credentials.
The temporary profile and project are removed by the process-group runner.

Snapshot includes committed transcript and Turn state atomically. Renderer
reload rehydrates committed messages from Python plus the current Main-owned
live tail and pending approvals. Runtime completion becomes a renderer
`agent_end` only after the final transcript, usage and terminal state commit.
Cancellation waits for Runtime `agent_end`; Runtime transport failure commits
a failed result when the Host remains available. Host restart fences active
Turns as interrupted. Main recreation discards pending prompts rather than
reusing stale approvals; committed history remains in Python. Main is the only
gRPC client and the renderer has neither Node access nor network permission.
Usage aggregates distinct physical provider requests without double counting
replayed operation identities, including work before cancellation/failure.
Permission denials and ordinary Read errors retain distinct durable results.

For an AI simulated/manual walkthrough, set `PI_PYTHON_READ_TURN_MANUAL=1` on
the Read Turn command. The isolated window stays open until closed, bounded by
a five-minute cleanup timeout. This harness covers root Turns and
Read; it does not enable production providers, attachments, transcript rewrites,
queue dispatch, installer packaging, or the full desktop application.

Large Read results (over 65,536 bytes) and binary results are immutable
Session-owned Artifacts in the private `artifacts/` directory beside the
Python database. Tool transcripts retain metadata and an initial preview of
at most 8,192 bytes. The existing Read ceiling remains 1 MiB; small UTF-8 text
keeps its inline behavior. Main relays authenticated `ReadArtifact` ranges
of at most 65,536 bytes and the tool consumer loads one window at a time.
Each read verifies Session/Main ownership, safe file type, size and SHA-256.
Changing the source cannot change a committed Artifact.
RPC cancellation signals the filesystem worker explicitly: chunked retrieval
stops without changing the snapshot, and interrupted creation rolls back its
metadata and removes incomplete output so the same Read key can be retried.

Artifacts survive reload and Host restart for their owning Session's lifetime.
There is no Session deletion API in this slice. Startup removes only named
incomplete outputs and orphaned published identities without committed metadata,
preserving unrelated files. `scripts/e2e/python-artifact-scenario.mts` covers
the actual Host/Runtime process path, ranges, pre-aborted requests, binary output,
cross-Session denial, restart, corruption and missing files. The Read Turn
Electron harness additionally exercises the production tool-result consumer
through preload/Main IPC. `tests/test_artifact_cancellation.py` synchronizes
real Host process cancellation after the first chunk of retrieval/creation and
checks worker termination, rollback and retry.

Glob and Grep use the same `workspace.read` grant and Turn lease as Read. Main
routes both tools through the authenticated gRPC `ExecuteTool` RPC; Renderer has
no gRPC or SQLite access. Unscoped searches honor default ignored directories,
`.pi-desktopignore`, the user global ignore file and the credential denylist.
Explicit in-workspace paths may search ignored trees but cannot cross canonical
workspace boundaries or symlinks. Results are newest-first and bounded to 128
KiB, 4,000 lines, 16,384 characters per line, bounded candidate files, and a
10-second search deadline. Grep skips binary files and supports content,
filesWithMatches and count output modes. `truncated` and `notice` are preserved
in the structured tool result; cancellation, lease checks, idempotent retries,
and redacted audit events remain Host-owned.
