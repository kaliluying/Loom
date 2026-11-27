# 25: Trigger a scheduled request through normal Turn admission

**What to build:** A saved local schedule triggers one owned Turn and records its result without bypassing Session permissions or duplicating execution after restart.

**Blocked by:** 06: Queue root requests and cancel an owned Turn, 15: Use a saved Provider configuration without exposing its secret.

**Status:** Draft - pending breakdown approval and tracker configuration.

- [ ] Preserve existing supported schedule timing, project binding, enable/disable, and persisted configuration semantics.
- [ ] Admit scheduled work through the same root queue, Runtime lease, capabilities, terminal commit, and notification path as interactive work.
- [ ] Use controlled clocks to cover due work, concurrent interactive work, disable, cancellation, and restart at the trigger boundary.
- [ ] Persist trigger identity and recovery outcome so a lost acknowledgement cannot accidentally launch the same scheduled occurrence twice.
- [ ] Demonstrate create/enable/trigger/inspect/disable through supported existing controls with a deterministic Provider.
