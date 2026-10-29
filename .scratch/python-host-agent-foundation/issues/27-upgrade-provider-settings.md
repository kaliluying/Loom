# 27: Upgrade settings and Provider secret references safely

**What to build:** A user upgrades fixture application settings and Provider bindings and can complete a Turn without re-entering secrets unnecessarily or exposing them.

Blocked by: 15, 26

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Define supported mappings and verification for existing settings and Provider/model references; retain platform secret-store references where compatible.
- [ ] Unavailable or incompatible credentials produce a recoverable explicit state rather than plaintext export or a silent fallback.
- [ ] Reuse the checkpointed single-writer migration boundary and prove interruption, retry, supported rollback, and unchanged unrelated settings.
- [ ] Verify migrated behavior through existing settings controls and a fixture-provider Turn with bounded redacted diagnostics.
- [ ] No production credential is read; fixture secrets cover both successful lookup and missing-secret recovery.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
