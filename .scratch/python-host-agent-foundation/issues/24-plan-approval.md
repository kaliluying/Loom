# 24: Approve a durable Plan checkpoint and execute it once

**What to build:** A user enters Plan mode, reviews a Host-written checkpoint, approves or rejects it, and observes at most one authorized execution.

Blocked by: 12, 14

Status: resolved
Execution: complete
Resolution: resolved

- [x] Preserve existing Plan tool policy, exact checkpoint content, approval fields, permission selection, and supported timeout behavior.
- [x] Keep checkpoint identity, content hash, approval, and execution state Host-owned; retry or reconnect cannot duplicate execution.
- [x] Rejection, cancellation, approval-versus-start races, and startup interruption preserve the existing no-replay safety fence.
- [x] Read-only grants cannot bypass Plan write restrictions, while explicitly permitted Shell behavior follows existing policy.
- [x] Demonstrate submit/review/approve/execute and rejection through actual desktop surfaces with fixture tools and no paid Provider.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented Plan approval checkpoint persistence and single controlled execution (Ticket 24). Added plan_approvals table (SCHEMA_VERSION = 15) with CAS claim and finish execution state transitions, artifact writing in .pi/<kind>/<filename>, and tool write/edit denial in Plan mode. Implemented 8 gRPC methods in Python Host, client methods in PythonHostClient, host link routing in PythonHostAgent, and desktop routes in PythonReadTurn. Verified with Python pytest and Desktop integration test.
