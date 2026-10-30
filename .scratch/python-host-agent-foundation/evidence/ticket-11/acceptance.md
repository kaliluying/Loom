# Ticket 11 acceptance - 2026-10-30

Status: Local behavioral acceptance passed on the uncommitted candidate based
on `58b6582640ae765fa8083c4b50ff9f063f8bcf00`; this is not remote-main or PR
integration validation. No Git remote is configured.

## Acceptance

| Requirement | Result | Evidence |
|---|---|---|
| Distinct `workspace.write` capability and Agent-root Turn ownership | PASS | `test_writes.py`; Electron Write permission path |
| Durable idempotency reservation and safe atomic replacement | PASS | `test_writes.py`; `test_write_service.py` |
| Pre-mutation, post-mutation and commit failure semantics | PASS | `test_failures_never_blindly_replay`; gRPC response-loss retry |
| Cancellation, revocation ordering, path policy and race protection | PASS | `test_writes.py`; `test_active_write_rpc_cancel_keeps_the_mutation_outcome` |
| Renderer IPC path, permission UI, durable transcript, reload and Host restart | PASS | `read-turn-e2e-final-pass.log`; `ticket-11/electron-results.json` |

## Executed evidence

| Check | Result |
|---|---|
| `uv run --locked --directory apps/python-host pytest -q` | PASS, 138 tests |
| Focused Write and cancellation tests | PASS, 26 tests |
| `pnpm --filter @pi-desktop/desktop typecheck` | PASS |
| `node scripts/e2e-python-read-turn.mjs` | PASS; 16 scenarios through real Electron, Preload, Main, Runtime, Python gRPC and SQLite harness |
| `pnpm test:e2e:python-host-electron` | PASS; existing Host/Artifact/Task Electron scenarios |
| `git diff --check` | PASS |

The Electron harness covers separate Read/Write permission, pending approval
reload, deny, allow-once durable result, cancellation without duplicate write,
path escape denial, Host restart/Snapshot recovery, and the prior Read,
Artifact, Task and TaskStop flows. The Python tests additionally cover
symlink/hardlink/FIFO/parent replacement, concurrent retries, interruption,
commit failure and redacted audit records. The test path uses only a
deterministic loopback Provider fixture; no real Provider, paid API,
credential, or user profile was used. Normal installed startup remains
unchanged.

## Review boundary

An independent subagent was unavailable because the task host had reached its
agent limit. The implementation received a main-agent read-only audit of the
filesystem race, reservation, cancellation, permission, transcript and
transport paths. Remote-main freshness, PR integration, packaging, real
Providers and Windows were not verified.
