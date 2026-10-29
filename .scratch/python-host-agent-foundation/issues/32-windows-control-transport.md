# 32: Prove the authenticated Windows Named Pipe control boundary

**What to build:** A real Electron Main client on Windows connects to a local Python Host over the agreed Named Pipe boundary and performs Health, Handshake, and isolated Session creation.

Blocked by: none

Status: ready-for-agent
Execution: blocked
Resolution: unresolved

- [ ] Verify support in the actual selected client/server bindings before committing to an implementation; protocol simulation is insufficient.
- [ ] Enforce current-user access controls, per-process bootstrap authentication, version negotiation, endpoint ownership, and collision handling.
- [ ] Demonstrate startup failure, disconnect, restart/token rotation, and normal cleanup on Windows with a separate fixture database.
- [ ] If the existing bindings cannot support the agreed boundary, record the concrete limitation and stop this ticket pending an explicit ADR-approved alternative; do not silently substitute TCP.
- [ ] This ticket establishes transport only; it does not claim secure Windows file Read, general tool parity, or packaged Windows support.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Environment blocked: no real Windows Named Pipe host is available; Unix and simulated tests cannot satisfy platform acceptance.
