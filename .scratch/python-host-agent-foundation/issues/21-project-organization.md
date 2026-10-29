# 21: Persist project groups and enforce their workspace scope

**What to build:** A user creates and reopens a project group with its existing supported root and instruction settings, and Sessions resolve against the correct authorized workspace.

Blocked by: 01

Status: in-progress
Execution: active
Resolution: unresolved

- [x] Preserve project identity, ordered roots, primary-root behavior, and the currently supported project settings contract.
- [ ] Use existing project UI through Main and Host persistence, including existing archive/restore and supported root-edit workflows.
- [x] Scope changes cannot silently widen old grants, move an active operation to another project, or detach roots still owned by Sessions.
- [ ] Exercise create/edit/reopen, invalid roots, restart, and an attempted cross-project Read using real temporary directories.
- [x] Only Python owns the new project domain; shipped Rust data is unchanged until the explicit upgrade tickets run.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.

- 2026-10-29: Implementation is integrated at `d905c19`, but the ticket remains unresolved pending the real UI/Main E2E. Evidence so far: combined Python Host suite passed with 70 tests, Python compile checks passed, `node --check scripts/e2e-python-host-project.mjs` passed, and staged whitespace checks passed. The project-group implementation includes schema v1/v2 migration into combined schema v3, stable identity, ordered/primary roots, settings, detached-root history, Session scope protection, and Python-only ownership; Rust data and default startup remain unchanged. Desktop typecheck and the real UI/Main E2E were not accepted from this candidate: the worktree lacked workspace `dist` declarations and Electron binary, producing environment failures; `verify:ui:*` was not run.
