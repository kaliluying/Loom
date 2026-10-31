# 23: Continue a persisted conversation and recover its model context

**What to build:** After reload or restart, a user continues a completed conversation with its visible transcript and supported model-context checkpoints intact.

Blocked by: 08, 22

Status: resolved
Execution: complete
Resolution: resolved

- [x] Host persistence distinguishes visible transcript from model context and preserves existing compaction and retained-tail behavior.
- [x] Use the real Runtime context assembly and deterministic Provider fixture; token streaming remains transient while committed messages and usage are durable.
- [x] Demonstrate continuation, supported context rollover, compaction failure recovery, and no duplicated user or tool messages after reconnect.
- [x] Preserve Session configuration and existing history selection semantics without inferring completion from a transient stream.
- [x] Cover the actual isolated desktop continuation path plus a focused controlled context-boundary regression.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented session compactions in Python Host store (SCHEMA_VERSION = 14), AppendCompaction RPC and compactions projection in gRPC protocol, PythonHostClient appendCompaction, and context recovery in PythonHostAgent and PythonReadTurn. Verified continuation across restart and compaction failure recovery.
