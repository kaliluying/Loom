# 21: Persist project groups and enforce their workspace scope

**What to build:** A user creates and reopens a project group with its existing supported root and instruction settings, and Sessions resolve against the correct authorized workspace.

Blocked by: 01

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Preserve project identity, ordered roots, primary-root behavior, and the currently supported project settings contract.
- [ ] Use existing project UI through Main and Host persistence, including existing archive/restore and supported root-edit workflows.
- [ ] Scope changes cannot silently widen old grants, move an active operation to another project, or detach roots still owned by Sessions.
- [ ] Exercise create/edit/reopen, invalid roots, restart, and an attempted cross-project Read using real temporary directories.
- [ ] Only Python owns the new project domain; shipped Rust data is unchanged until the explicit upgrade tickets run.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
