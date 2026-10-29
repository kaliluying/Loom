# 23: Continue a persisted conversation and recover its model context

**What to build:** After reload or restart, a user continues a completed conversation with its visible transcript and supported model-context checkpoints intact.

**Blocked by:** 08: Complete a permissioned Read Turn from an isolated desktop window, 22: Persist Session organization and history discovery.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Host persistence distinguishes visible transcript from model context and preserves existing compaction and retained-tail behavior.
- [ ] Use the real Runtime context assembly and deterministic Provider fixture; token streaming remains transient while committed messages and usage are durable.
- [ ] Demonstrate continuation, supported context rollover, compaction failure recovery, and no duplicated user or tool messages after reconnect.
- [ ] Preserve Session configuration and existing history selection semantics without inferring completion from a transient stream.
- [ ] Cover the actual isolated desktop continuation path plus a focused controlled context-boundary regression.
