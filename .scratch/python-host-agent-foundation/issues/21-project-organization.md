# 21: Persist project groups and enforce their workspace scope

**What to build:** A user creates and reopens a project group with its existing supported root and instruction settings, and Sessions resolve against the correct authorized workspace.

Blocked by: 01

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Preserve project identity, ordered roots, primary-root behavior, and the currently supported project settings contract.
- [x] Use existing project UI through Main and Host persistence, including existing archive/restore and supported root-edit workflows.
- [x] Scope changes cannot silently widen old grants, move an active operation to another project, or detach roots still owned by Sessions.
- [x] Exercise create/edit/reopen, invalid roots, restart, and an attempted cross-project Read using real temporary directories.
- [x] Only Python owns the new project domain; shipped Rust data is unchanged until the explicit upgrade tickets run.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Implementation is integrated at `d905c19`, but the ticket remains unresolved pending the real UI/Main E2E. Evidence so far: combined Python Host suite passed with 70 tests, Python compile checks passed, `node --check scripts/e2e-python-host-project.mjs` passed, and staged whitespace checks passed. The project-group implementation includes schema v1/v2 migration into combined schema v3, stable identity, ordered/primary roots, settings, detached-root history, Session scope protection, and Python-only ownership; Rust data and default startup remain unchanged. Desktop typecheck and the real UI/Main E2E were not accepted from this candidate: the worktree lacked workspace `dist` declarations and Electron binary, producing environment failures; `verify:ui:*` was not run.

- 2026-10-29: Remaining local acceptance completed on `9b2a842` plus the recorded uncommitted harness delta. Real ProjectsPage/Create dialog/store → preload → production Main project IPC → Python gRPC/SQLite passes creation/activation, editor primary/order/removal, archive → reload → restore, updated settings and Host restart. Negative Reads are checked before and after editing, and a running Host Turn retains its original Session workspace. Python baseline: 92 passed; focused desktop checks: 11 passed. AI simulated native-window archive/restore walkthrough passed. Independent read-only review identified three harness gaps; all were fixed, rerun and accepted in focused follow-up with no remaining findings. Evidence and scope limits: [acceptance report](../evidence/ticket-21/acceptance.md). The older environment-blocked note above is superseded for this candidate. No commit, production-provider run, installed-profile test or default cutover is claimed.

- 2026-10-30: Closed local acceptance on the combined Ticket 09/10 candidate (`9b2a842` plus uncommitted changes). Python Host tests passed (112), Desktop typecheck passed, and the final production Main/ProjectsPage Electron scenario exited 0. Consolidated evidence is in [acceptance.md](../evidence/ticket-21/acceptance.md); the final Electron output is `../evidence/ticket-21/electron-e2e-closure-2026-10-30.log`. No Git remote is configured, so remote-main freshness and PR integration remain unverified. No commit, push, merge, production Provider, paid API or real credential was used.
