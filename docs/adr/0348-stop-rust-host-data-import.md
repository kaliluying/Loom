# ADR 0348: Stop importing retired Rust Host data

- Status: Accepted for implementation
- Date: 2026-11-03
- Related: ADR 0010, ADR 0346, ADR 0347

## Context

ADR 0347 retired the Rust Host but retained a one-time importer for legacy
Rust databases, transcripts, and settings. That compatibility path kept the
old schema, secret format, project-group migration state, and project-group RPC
in the current product after the Rust runtime had already been removed.

Continuing the importer would make every current startup depend on a retired
data contract and blur Python Host schema ownership. Existing Rust files must
still be left recoverable if a user needs to open them with an older release.

## Decision

1. The current desktop does not read, copy, upgrade, import, or rewrite a
   data-root `pi.sqlite`, Rust session transcripts, legacy secret files, or
   legacy project-group state.
2. Python Host opens only `python-host/host.sqlite`. Existing Python Host
   schemas upgrade in place to schema v18. The v18 cleanup preserves current
   Python data and removes retired import bookkeeping tables.
3. A database with an unsupported schema, unrelated tables, or retired
   migration metadata in schema v18 fails closed without schema writes.
4. Project groups route only through Python Host. The retired
   `ImportProjectGroups` RPC is replaced by
   `ReplaceProjectGroupSessionRoots`, which updates the bounded Session-root
   safety snapshot without importing groups. Electron no longer creates an
   ownership marker or keeps a fallback path.
5. Files with a `.rs` extension remain ordinary editable source files with
   syntax highlighting. This decision concerns Host data and runtime
   compatibility, not editor language support.

## Consequences

- Users with data only in a retired Rust database must use an older released
  application to migrate it. The current application leaves that database and
  any legacy transcripts or secrets in place. Storage relocation also leaves
  those retired source paths byte-for-byte intact and omits them from the new
  destination.
- Current Python Host databases continue to upgrade without losing their
  projects, sessions, settings, credentials, or project-group records.
- The retired schema importer, secret conversion, migration bookkeeping, and
  project-group import protocol are removed from the current support surface.
- Host startup has one data format and one project-group authority.

## Supersedes

- ADR 0347 migration/import clauses
- ADR 0346 database-import and ownership-marker clauses
