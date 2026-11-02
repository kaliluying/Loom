# ADR 0346: Migrate local project groups to the Python Host

- Status: Accepted for implementation
- Date: 2026-10-29
- Related: ADR 0011, ADR 0249, ADR 0338, ADR 0345

## Context

Project groups are a capability slice shared by workspace IPC, session launch,
sidecar context assembly, and remote-project handling. Moving only the local
group records while leaving the rest of the Host on Rust requires one routing
boundary; otherwise callers can read and write two stores without knowing it.
The migration also has to preserve existing group identities, settings, root
order, and Session root references.

## Decision

1. Electron Main owns the `ProjectGroupHost` routing boundary. On the
   macOS/Linux primary path, local project groups and their memory, instructions,
   and context are served by the Python Host after database migration. Remote
   project groups remain Rust-owned; the local desktop uses Python exclusively; Rust remains available only for
   remote/headless Host boundaries.
2. Startup starts the Python Host and exposes the capability only after its
   private database is ready. Database upgrade and any Rust-schema import are
   performed by the Python Host startup path; Electron Main does not read or
   write a Rust project-group projection. Local group updates use the Python
   Host's Session-root snapshot for detach checks.
3. Main persists Python ownership intent in its private data directory before
   import. Once intent exists, a Python Host or import failure makes the
   capability unavailable and clears the Main workspace snapshot, including
   across cold Main restarts. An existing Python database from a pre-marker
   development build is conservatively treated as ownership intent. Callers
   never silently resume a stale local projection after a possible import.
4. The Python process is the required local desktop capability runtime. Its authenticated gRPC endpoint is private to
   Electron Main and uses the existing separate-database and lifecycle
   guarantees from ADR 0338.

## Consequences

### Positive

- Local project-group state has one authoritative store after migration.
- Rust continues to serve remote/headless groups and other remote Host
  boundaries.
- Local desktop startup fails closed instead of presenting stale local project
  metadata when Python is unavailable.
- Existing renderer IPC and project-group shapes remain unchanged.

### Negative

- Electron Main must maintain a mixed local/remote route until all relevant
  capabilities migrate.
- A Python Host failure temporarily disables local project-group operations and
  requires the normal Host restart/recovery path.
- Packaged distribution must provide a supported Python runtime before this
  capability can be enabled for release builds.

## Alternatives rejected

- Keeping local groups in Rust while only adding Python reads was rejected
  because writes would create divergent authority.
- Falling back to Rust after a successful migration was rejected because the
  Rust projection can be stale and would make the visible state non-durable.
- Moving remote groups to Python in this slice was rejected because remote
  ownership and transport remain Rust Host responsibilities.
