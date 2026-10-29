# 38: Remove the replaced Rust Host path without orphaning consumers

**What to build:** The accepted Python-backed product builds and runs without a remaining dependency on the replaced Rust Host or migration-only compatibility path.

Blocked by: 35, 36, 37

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Verify every retained Host consumer, SDK surface, and data-domain owner is covered by the accepted parity ledger before removing the old implementation.
- [ ] Remove replaced runtime startup, adapters, build/package hooks, and tests that exclusively target the retired path while preserving still-required upgrade readers and fixtures.
- [ ] Retain the ability to upgrade supported existing data; retirement cannot delete the only implementation of the documented recovery contract.
- [ ] Run the relevant clean build, generated-contract checks, package smoke paths, and retained user-path regressions against the same candidate.
- [ ] Update synchronized architecture and policy documentation and report any intentionally retained Rust dependency with its actual unrelated owner; do not delete it merely by language.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
