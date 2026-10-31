# 25: Trigger a scheduled request through normal Turn admission

**What to build:** A saved local schedule triggers one owned Turn and records its result without bypassing Session permissions or duplicating execution after restart.

Blocked by: 06, 15

Status: resolved
Execution: complete
Resolution: resolved

- [x] Preserve existing supported schedule timing, project binding, enable/disable, and persisted configuration semantics.
- [x] Admit scheduled work through the same root queue, Runtime lease, capabilities, terminal commit, and notification path as interactive work.
- [x] Use controlled clocks to cover due work, concurrent interactive work, disable, cancellation, and restart at the trigger boundary.
- [x] Persist trigger identity and recovery outcome so a lost acknowledgement cannot accidentally launch the same scheduled occurrence twice.
- [x] Demonstrate create/enable/trigger/inspect/disable through supported existing controls with a deterministic Provider.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented scheduled task execution through normal Turn admission (Ticket 25). Upgraded HostStore schema to version 16 with scheduled_tasks and task_runs tables. Supported CRUD, timing calculation for manual/hourly/interval/daily/weekly, single-run execution with overlap prevention (SCHEDULE_ALREADY_RUNNING), contract mode rejection, session reuse for session_mode="reuse", and startup recovery to abort orphaned running tasks and reschedule future occurrences without storming. Exposed 8 gRPC methods in Python Host, client methods in PythonHostClient, IPC handlers in PythonHostAgent, and dispatch routes in PythonReadTurn. Verified with Python pytest and Desktop integration tests.
