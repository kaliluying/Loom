# Ticket 09 acceptance — 2026-10-30

Status: Local behavioral acceptance and independent read-only review passed; closed locally.
Candidate: worktree `HEAD` `9b2a8422dc7bbfb0d289aea9e9f80f92683c5598` plus the tested, uncommitted migration changes. This is not remote-main or PR integration validation; no Git remote is configured.

## Acceptance

| Requirement | Result | Evidence |
|---|---|---|
| Parent Turn owns the child Task; scoped Task lease and Runtime Generation fence child reads/results | PASS | `host-e2e-latest-2026-10-30.log`; `test_tasks.py`; `python-host-scenario.mts` |
| Parent/child projection and transcript survive reload without creating a second Session | PASS | `electron-results.json`; `../ticket-08/python-read-turn-latest-2026-10-30.log` |
| Normal completion, child Provider failure, admission limit, parent cancellation and stale result after restart | PASS | `host-e2e-latest-2026-10-30.log`; `python-host-scenario.mts`; `test_tasks.py` |
| Cancellation settles owned execution and leaves no Provider stream | PASS | Electron TaskStop result and Node parent-cancellation assertions; active fixture request count returns to zero |
| One delegated Runtime uses deterministic Provider and real Host persistence; no recursive delegation | PASS | Node process scenario and production Electron Read Turn harness; child fixture exposes only Read |

## Executed evidence

| Check | Result | Record |
|---|---|---|
| `pnpm test:e2e:python-host` (real Host/Runtime process scenario and runner cleanup tests) | PASS | `host-e2e-latest-2026-10-30.log` |
| `node scripts/e2e-python-read-turn.mjs` (production Renderer → Preload → Main → Python Host path) | PASS; Task completion and TaskStop cancellation included | `../ticket-08/python-read-turn-latest-2026-10-30.log`, `electron-results.json` |
| Python Host pytest suite | PASS, 112 tests | `python-tests-latest-2026-10-30.log` |
| Agent Runtime Vitest | PASS, 1,565 tests | `runtime-tests-latest-2026-10-30.log` |
| Host Runtime Vitest | PASS, 165 tests | `host-runtime-tests-latest-2026-10-30.log` |
| Desktop typecheck | PASS, exit 0 | `../ticket-21/desktop-typecheck-final-2026-10-30.log` |

The earlier 03:05–03:06 Asia/Shanghai scenario recorded
SHA-256 values are `f993e5d4e93c925466e6cc6125c34765038fd23ec792640c19768a323b653ace`
for `scripts/e2e/python-host-scenario.mts`, `cc9f35e68096312a3176f06013321da814c5e97f811142e576906735b5e014ee`
for `scripts/e2e/python-read-turn-main.mts`, and
`58d0c60674f2cdad09753f95dd331cd745f0d2550150c707134b6078d84c814c` for
`packages/agent-runtime/src/runtime.ts`. The later follow-up adds an isolated
evidence-directory override to the Electron harness; its current fingerprint is
recorded in the source manifest below.

No real Provider, paid API, credential, installed profile, or full-app `verify:ui:*`
run was used.

## Review and combined-candidate follow-up

Independent read-only review found no remaining Ticket 09 blocker in delegated
execution, Electron Task/TaskStop coverage or traceability. The Artifact findings
were tracked separately under Ticket 10.

After the shared Host cancellation fix, the combined candidate passed again:

| Check | Result | Record |
|---|---|---|
| Python Host pytest suite | PASS, 114 tests | `../ticket-10/python-tests-followup-2026-10-30.log` |
| Host/Runtime process E2E and runner cleanup tests | PASS | `../ticket-10/host-e2e-followup-2026-10-30.log` |
| Electron Read Turn, including Task/TaskStop and recovery | PASS | `../ticket-10/electron-e2e-followup-2026-10-30.log` |
| Isolated Electron Task results | PASS | `../ticket-10/cancellation-followup/ticket-09/electron-results.json` |
| Tested uncommitted source manifest | SHA-256 | `../ticket-10/source-sha256-followup-2026-10-30.json` |

This closes local acceptance only. Remote-main freshness, PR integration and
installed-app/provider validation remain outside this evidence.

The focused follow-up review record is
`../ticket-10/review-followup-2026-10-30.md`. A separate native-window AI simulated
walkthrough confirmed delegated completion and reload through visible controls;
see `../ticket-10/usability-followup/acceptance.md` for observations and limits.
