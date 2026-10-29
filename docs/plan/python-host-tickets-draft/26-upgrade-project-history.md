# 26: Upgrade an existing project and conversation without losing data

**What to build:** Opening an isolated copy of a supported Rust database upgrades project and conversation state and lets the user continue it under Python.

**Blocked by:** 21: Persist project groups and enforce their workspace scope, 23: Continue a persisted conversation and recover its model context.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Inventory and map project, Session, transcript, context, and owned execution identities from representative supported old schemas; reject unknown schemas before writes.
- [ ] Acquire exclusive ownership, verify a recoverable backup, and record a resumable migration checkpoint before changing durable state.
- [ ] Fault injection before and after each committed migration boundary preserves source data and resumes or restores according to an explicit supported rollback contract.
- [ ] Compare identities, counts, representative content, and relationships, then reopen and continue a migrated Session through the existing desktop path.
- [ ] Rust and Python never concurrently write the same durable domain; evidence uses copied fixtures, never a real user database.
