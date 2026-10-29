# 04: Run and commit one no-tool Turn through the real Agent Runtime

**What to build:** A user request runs through Electron Main and the existing Node Agent Runtime and produces a durable Python Host-owned Turn result without invoking system tools.

Blocked by: 01

Status: resolved
Execution: pending
Resolution: resolved

- [x] Use the real Pi/Runtime wiring with a deterministic Provider fixture only at the external model boundary.
- [x] Host admission binds the Turn to its Session and Runtime Generation and issues a bounded Execution Lease; competing root requests cannot execute concurrently.
- [x] Model deltas remain on the Runtime-to-desktop path; the Host validates the Turn Result Proposal and commits transcript, usage, notification state, and terminal status atomically.
- [x] Repeated terminal proposals return the committed result; wrong ownership, expired lease, and changed payloads cannot change it.
- [x] Demonstrate successful completion, provider failure, and commit failure through the real Main/Runtime/Host process boundary; no model credentials or paid calls are used.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Resolved on integration branch `codex/python-host-integration` at `934a396`. Evidence: `uv run --locked --directory apps/python-host pytest -q` passed with 64 tests; `pnpm --filter @pi-desktop/desktop typecheck` passed; `git diff --check` passed. The real Node/Main/Runtime/Host and Electron Main/Runtime/Host scenarios passed before the final documentation-only integration refresh. No `verify:ui:*`, live Provider, credential, or paid API was used. Rust Host remains the normal startup path.
