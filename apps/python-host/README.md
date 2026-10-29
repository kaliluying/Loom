# Python Host

This package is the first Python Host vertical slice. It owns its SQLite
database and exposes the local Protobuf/gRPC control plane over a Unix domain
socket on macOS/Linux. The existing Rust Host remains the default desktop Host
until later migration slices replace one capability group at a time.

## Development

From the repository root:

```sh
uv sync --locked --project apps/python-host --group dev
uv run --locked --directory apps/python-host pytest -q
pnpm test:e2e:python-host
pnpm test:e2e:python-host-electron
node scripts/e2e-python-host-project.mjs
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

This is an isolated development entry, not the normal desktop startup or an
OS sandbox against arbitrary same-user native code. Named Pipe transport,
untrusted extension identities, grant revocation, and full product migration
remain future slices.

Session creation and Read grants accept optional idempotency keys (up to 256
characters). Retain the key across response loss or Host restart to recover the
original result. These commands share a Host-wide key namespace: changing the
operation, intended Session, canonical project, effective title, or capability
returns `ALREADY_EXISTS` / `IDEMPOTENCY_CONFLICT`. Omitted or empty keys retain
legacy creation behavior. Command state, lifecycle event, and retry result
commit together in the schema version 2 database, which migrates existing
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
with temporary roots, Host restart, and Main/Host connection markers; normal
desktop startup continues to select Rust.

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
