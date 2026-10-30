# Ticket 10 acceptance — 2026-10-30

Status: Local behavioral acceptance and focused independent review passed after cancellation repair; closed locally.
Candidate: worktree `HEAD` `9b2a8422dc7bbfb0d289aea9e9f80f92683c5598` plus the tested, uncommitted migration changes. This is not remote-main or PR integration validation; no Git remote is configured.

## Acceptance

| Requirement | Result | Evidence |
|---|---|---|
| Immutable Artifact identity, byte size, SHA-256, Session ownership and bounded transcript metadata | PASS | `host-e2e-followup-2026-10-30.log`; `test_artifacts.py` |
| Bounded range reads revalidate scope and reject unauthorized, corrupt, missing, unsafe and oversized reads | PASS | `host-e2e-followup-2026-10-30.log`; `test_artifacts.py`; `tool-artifacts.test.ts` |
| Main-mediated preview works in the existing tool-result consumer; small text Read remains inline | PASS | `cancellation-followup/ticket-10/electron-results.json`; `electron-e2e-followup-2026-10-30.log`; `desktop-artifact-tests-final-2026-10-30.log` |
| Restart, partial range retrieval, size limits, binary result and cross-Session denial | PASS | `host-e2e-followup-2026-10-30.log`; `cancellation-followup/ticket-10/electron-results.json` |
| Real Host observes cancellation after processing a chunk, stops retrieval/creation, preserves immutable content and permits retry | PASS | `artifact-cancellation-regression-2026-10-30.log`; `test_artifact_cancellation.py` |
| Storage lifetime and crash cleanup preserve unrelated files | PASS | `test_artifacts.py`; Python Host README |

## Executed evidence

| Check | Result | Record |
|---|---|---|
| `pnpm test:e2e:python-host` (real Python Host/Runtime process scenario) | PASS; includes immutable content, bounded reads, binary, scope, pre-aborted requests, restart, corruption and missing-file checks | `host-e2e-followup-2026-10-30.log` |
| `PI_PYTHON_READ_TURN_EVIDENCE=.scratch/python-host-agent-foundation/evidence/ticket-10/cancellation-followup node scripts/e2e-python-read-turn.mjs` | PASS; production IPC, bounded chunk paging, reload recovery, foreign-Session denial and Task/TaskStop | `electron-e2e-followup-2026-10-30.log`, `cancellation-followup/ticket-10/electron-results.json` |
| Python Host pytest suite | PASS, 114 tests | `python-tests-followup-2026-10-30.log` |
| Focused Artifact tests, including active read/write cancellation through a separate real Host process | PASS, 13 tests | `artifact-cancellation-regression-2026-10-30.log` |
| Desktop Artifact/tool presentation tests | PASS, 34 tests | `desktop-artifact-tests-final-2026-10-30.log` |
| Shared package tests, including the Artifact IPC contract | PASS, 1,344 tests across 106 files | `shared-artifact-tests-latest-2026-10-30.log` |
| Desktop typecheck | PASS, exit 0 | `desktop-typecheck-followup-2026-10-30.log` |

## Review findings and regression

The first independent review identified an active-cancellation evidence gap
and an ambiguous Host-log path. The earlier process log is actually
`../ticket-09/host-e2e-latest-2026-10-30.log`; its Python suite record is
`../ticket-09/python-tests-latest-2026-10-30.log`. The follow-up logs above
are local to this directory.

A synchronized real-process regression exposed a production defect:
`context.cancelled()` stayed false inside the worker after RPC cancellation.
The failing baseline is retained in
`artifact-cancellation-baseline-probe-2026-10-30.log` (1 failed) and the initial
follow-up in `artifact-cancellation-followup-2026-10-30.log` (1 failed, 11 passed).
Both `ReadArtifact` and `ExecuteTool` now signal their worker with an explicit
thread-safe Event when the handler exits. The regression waits until one chunk
has been processed, cancels the real RPC, and verifies Host-side observation and
exit. Read retry preserves bytes/identity; write cancellation leaves no partial
file or success event, rolls back, and permits an identical-key retry.

The Node scenario separately covers a pre-aborted request. It is no longer
presented as proof of active server cancellation. All test synchronization is
in the test process; no production test hook or arbitrary sleep was added.
`source-sha256-followup-2026-10-30.json` fingerprints the tested dirty source.

The older `electron-e2e-2026-10-30.log` is retained as historical evidence of a
failed first standalone run (it timed out waiting for a completed UI Turn). It is
superseded by the later full Read Turn Electron run at 03:06
Asia/Shanghai, which exercised Artifact paging, reload and ownership through the
production consumer and exited 0. The separate Host process Artifact scenario
also passed at 03:05. Both have now passed again after the cancellation repair,
using the follow-up logs above and a separate Electron evidence directory.

No real Provider, paid API, credential, installed profile, or full-app
`verify:ui:*` run was used.

## Local closure

Focused round-2 independent read-only review resolved both original findings and
identified no remaining local acceptance blocker. The reviewer verified all 49
source fingerprints and evidence paths without editing files or rerunning tests;
see `review-followup-2026-10-30.md`.

A separate native-window AI simulated walkthrough completed Artifact range
retrieval and delegated Task progress/reload using visible controls:
`usability-followup/acceptance.md`. This does not establish installed-app UX or
real-model language understanding.

The Python commands used for the follow-up logs were:

```sh
apps/python-host/.venv/bin/python -m pytest apps/python-host/tests/test_artifact_cancellation.py apps/python-host/tests/test_artifacts.py -q -s
apps/python-host/.venv/bin/python -m pytest apps/python-host/tests -q
pnpm --filter @pi-desktop/desktop typecheck
```

Local acceptance is closed on this uncommitted candidate. Remote-main freshness,
PR integration and normal installed startup remain unverified.
