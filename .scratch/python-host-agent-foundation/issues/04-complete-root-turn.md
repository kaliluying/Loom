# 04: Run and commit one no-tool Turn through the real Agent Runtime

**What to build:** A user request runs through Electron Main and the existing Node Agent Runtime and produces a durable Python Host-owned Turn result without invoking system tools.

Blocked by: 01

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Use the real Pi/Runtime wiring with a deterministic Provider fixture only at the external model boundary.
- [ ] Host admission binds the Turn to its Session and Runtime Generation and issues a bounded Execution Lease; competing root requests cannot execute concurrently.
- [ ] Model deltas remain on the Runtime-to-desktop path; the Host validates the Turn Result Proposal and commits transcript, usage, notification state, and terminal status atomically.
- [ ] Repeated terminal proposals return the committed result; wrong ownership, expired lease, and changed payloads cannot change it.
- [ ] Demonstrate successful completion, provider failure, and commit failure through the real Main/Runtime/Host process boundary; no model credentials or paid calls are used.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
