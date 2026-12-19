# ADR 0351: Retire Python Host and make Node Local Host the only runtime

- Status: Accepted
- Date: 2026-12-19

## Context

ADR 0349 introduced Node Local Host as an opt-in replacement while the Python
Host remained the default. Node Host now implements the Local Host
responsibilities and is packaged and started by the desktop. Maintaining a
second Host runtime, launcher, CI lane, and rollback implementation duplicated a
privileged execution path and kept a separate Python distribution in every
release.

The existing user database is located at python-host/host.sqlite. Its path is
persisted compatibility state and can be opened by Node without relocating or
rewriting the directory name.

## Decision

1. Node Local Host is the sole shipped and supported Local Host implementation
   and runs in Electron utilityProcess. Electron Main remains a thin
   orchestrator; Renderer and Agent Runtime do not access SQLite directly.
2. Remove the Python Host runtime, launcher, fallback, CI setup, packaging,
   active tests, and active operational documentation. Do not retain a Python
   parity lane. ADR 0349 and the earlier migration ADRs remain historical
   decision records only.
3. Keep the existing python-host/host.sqlite path and upgrade that database in
   place under Node Host ownership. Do not copy, rename, or delete user data.

## Consequences

- Desktop release artifacts and CI no longer require Python or uv for the Host.
- Node Host tests validate persistence, permissions, process recovery, and
  packaging without invoking Python.
- The legacy python-host data directory name remains visible in storage paths
  solely to preserve existing installations.
- Older application releases may still contain Python Host, but current builds
  do not provide a runtime, launcher, fallback, or parity path.
