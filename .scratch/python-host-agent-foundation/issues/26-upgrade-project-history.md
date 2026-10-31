# 26: Upgrade an existing project and conversation without losing data

**What to build:** Opening an isolated copy of a supported Rust database upgrades project and conversation state and lets the user continue it under Python.

Blocked by: 21, 23

Status: resolved
Execution: verified
Resolution: resolved

- [x] Inventory and map project, Session, transcript, context, and owned execution identities from representative supported old schemas; reject unknown schemas before writes.
- [x] Acquire exclusive ownership, verify a recoverable backup, and record a resumable migration checkpoint before changing durable state.
- [x] Fault injection before and after each committed migration boundary preserves source data and resumes or restores according to an explicit supported rollback contract.
- [x] Compare identities, counts, representative content, and relationships, then reopen and continue a migrated Session through the existing desktop path.
- [x] Rust and Python never concurrently write the same durable domain; evidence uses copied fixtures, never a real user database.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-11-01: Verified in-place upgrade, fault-injection rollback contract, and session continuation in apps/python-host/tests/test_upgrade_project_history.py and apps/desktop/test/python-host-upgrade-project-history.test.mjs.
