# 02: Revoke Read access and inspect safe Audit Events

**What to build:** An approved Session can read a fixture, revoke that grant, and observe subsequent access denied with a durable, redacted account of each security decision.

Blocked by: none

Status: resolved
Execution: active
Resolution: resolved

- [x] Grant, deny, and revoke are authenticated operations with Session/project isolation and idempotent revoke semantics.
- [x] Define the Read admission point: revocation prevents later admissions, and any admitted read follows a documented, deterministic in-flight policy.
- [x] Audit Events record Principal, scope, decision, ToolCall identity where applicable, safe argument summary, and outcome without file contents or credentials.
- [x] After restart, revocation and audit records remain observable through the trusted client; another Session cannot access or change them.
- [x] Run real-process grant/read/revoke/deny coverage plus controlled revocation-race, rollback, and redaction regressions.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Dispatched from shared baseline `9421cc1ac881c62b0b99297bb92008e41201bbb1` to dedicated branch/worktree `codex/python-host-ticket02`. Acceptance is pending implementation, integration, and review.

- 2026-10-29: Resolved on integration branch `codex/python-host-integration` at `9353343`. Evidence: `apps/python-host/.venv/bin/python -m pytest -q` passed with 58 tests, including revoke races, rollback, restart, isolation, and redaction regressions; `pnpm test:e2e:python-host` passed the real-process grant/read/revoke/deny flow; `pnpm test:e2e:python-host-electron` passed the Electron Main -> Python Host boundary. Audit payloads remain bounded and redacted.
