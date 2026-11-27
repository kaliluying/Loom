# 22: Persist Session organization and history discovery

**What to build:** A user reopens, renames, searches, archives, restores, and deletes fixture Sessions using the existing supported desktop workflows.

**Blocked by:** 06: Queue root requests and cancel an owned Turn.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Preserve stable Session identity, project binding, ordering, and current soft-delete or explicit deletion semantics.
- [ ] Route supported history discovery and Session mutations through Main and Host, with retry safety and durable observable outcomes.
- [ ] Reject wrong-project mutations and define how deletion interacts with grants, pending work, and owned artifacts.
- [ ] Demonstrate organization and history discovery across restart with realistic stored fixtures and existing UI projections.
- [ ] Keep active Turn mutation guarded by the existing lifecycle contract; remote-session behavior is not newly implemented here.
