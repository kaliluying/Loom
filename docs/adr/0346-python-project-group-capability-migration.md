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

1. Electron Main owns the `ProjectGroupHost` routing boundary. Non-legacy local
   project groups and their memory, instructions, and context are served by the
   Python Host after a successful import. Remote and legacy local project groups
   remain Rust-owned for compatibility.
2. Startup reads the Rust project-group projection and settings, imports
   non-legacy local groups into the private Python database with their existing
   IDs and timestamps, and imports non-remote Session roots. The import is idempotent
   and completes before startup exposes the capability to callers; local
   group updates refresh the Rust Session-root snapshot before detach checks.
3. Main persists Python ownership intent in its private data directory before
   import. Once intent exists, a Python Host or import failure makes the
   capability unavailable and clears the Main workspace snapshot, including
   across cold Main restarts. An existing Python database from a pre-marker
   development build is conservatively treated as ownership intent. Only a
   profile that has never started Python can retain the Rust compatibility
   path when Python startup fails; callers never silently resume a stale Rust
   local projection after a possible import.
4. The Python process is an optional capability runtime during this
   incremental migration. Its authenticated gRPC endpoint is private to
   Electron Main and uses the existing separate-database and lifecycle
   guarantees from ADR 0338.

## Consequences

### Positive

- Local project-group state has one authoritative store after migration.
- Rust continues to serve remote groups and all not-yet-migrated capabilities.
- Profiles without Python ownership retain startup compatibility. Established
  and partially attempted migrations fail closed instead of presenting stale
  local project metadata.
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
