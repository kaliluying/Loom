# Ticket 21 acceptance — 2026-10-29

Candidate: `9b2a8422dc7bbfb0d289aea9e9f80f92683c5598` plus the uncommitted
project-harness changes. Local main has that same base. This is local acceptance,
not a PR integration gate; no remote-main refresh or merge was performed.

Tested harness SHA-256:

- `scripts/e2e-python-host-project.mjs`:
  `d6012c999f9ba34d33b11dbda4b3b86f6a5a63392ef6b233fc19c0c6161fd6a3`
- `scripts/e2e/python-host-project.tsx`:
  `b9fe22f9852dd91fe685b1d06b4c24df9b060ecc3ba4a33c0b9d51beabdadaab`

## Executed checks

| Check | Result | Evidence |
| --- | --- | --- |
| `apps/python-host/.venv/bin/python -m pytest apps/python-host/tests -q` | PASS, 92 tests before the 09/10 additions | `python-tests.log` |
| `node --test apps/desktop/test/isolated-session-launch.test.mjs apps/desktop/test/project-group-host.test.mjs apps/desktop/test/python-project-group-wire.test.mjs` | PASS, 11 tests | `desktop-tests.log` |
| `node scripts/e2e-python-host-project.mjs` | PASS | `electron-e2e.log` |
| `node --check scripts/e2e-python-host-project.mjs` | PASS | command exit 0 |

The Electron run uses real production ProjectsPage, ProjectCreateDialog,
renderer store, preload/Main project IPC, authenticated gRPC, Python persistence
and temporary filesystem roots. The external native chooser returns the
temporary creation folder. Unmigrated Rust domains use bounded fixture responses.

The run demonstrates:

1. Create through Add project, choose a folder, submit and activate the same
   Python-owned group; reject a missing-root request through Main.
2. Edit name, primary-first ordering and unused root removal. Background-state
   completion preserves the draft. This is a controlled renderer state transition,
   not a claim that the fixture launches a production background agent.
3. Reject root detach while a durable Session owns the root. A real Host running
   Turn remains running and bound to the original Session root after editing.
4. Deny same-group additional-root and cross-project Reads both before and after
   editing, so updating project scope cannot widen the old Session grant.
5. Archive, reload, restore; local preferences survive reload, while durable
   identity, primary and roots remain unchanged (`archived.png`, `restored.png`).
6. Update instructions/memory through Main. Restart Python and verify both groups'
   identities, the edited name, primary, exact ordered roots and updated settings.

## AI simulated usability walkthrough

Role: an existing desktop user organizing one local project. This was an AI
simulation with implementation context, not first-user research.

The isolated `Python project integration` window used a fresh test profile and
real ProjectsPage at 1280×900. Using native accessibility controls, opened
“Open actions for Python project edited”, chose “Archive project”, observed the
ARCHIVED section and Archived badge, reopened actions, chose “Restore project”
and observed the item return to ALL PROJECTS. The folder list and project name
remained visible, with no overlapping controls in the inspected rendering.
The window was then closed, releasing its test Host/profile.

Result: PASS for finding and completing archive/restore and observing feedback.
No blocking usability finding in this scoped task. Creation/editor validation is
automated above; mobile, other languages, real providers and the full installed
application were not manually exercised.

## Review

Independent read-only review against `9b2a842` identified three existing harness
gaps: UI creation, complete restart assertions and post-edit scope checks.
All three were addressed and the strengthened Electron run passed.
Focused follow-up review reported no remaining findings, including the active
Turn assertion. Review used source and the executed log; it did not independently
rerun the Electron command.

No shipped Rust data, normal startup defaults, dependencies or user profiles
were changed. `verify:ui:*` and real providers were not run. Desktop typecheck
was still pending when this 2026-10-29 review note was written. It was rerun
successfully on the combined 09/10 candidate below.

## 2026-10-30 final combined-candidate acceptance

Candidate: worktree `HEAD` `9b2a8422dc7bbfb0d289aea9e9f80f92683c5598` plus the
current uncommitted migration changes, including Tickets 09/10. Final local
checks:

| Check | Result | Evidence |
| --- | --- | --- |
| `apps/python-host/.venv/bin/python -m pytest apps/python-host/tests -q` | PASS, 112 passed | `python-tests-final-2026-10-30.log` |
| `pnpm --filter @pi-desktop/desktop typecheck` | PASS, exit 0 | `desktop-typecheck-final-2026-10-30.log` |
| `node scripts/e2e-python-host-project.mjs` | PASS, exit 0 | `electron-e2e-closure-2026-10-30.log` |

The final Electron run exercised production ProjectsPage/create dialog/store,
preload and Main project IPC, authenticated Python gRPC/SQLite, create/edit,
archive/reload/restore, Host restart, and invalid-root, Read-scope and active
Session detach denials. The harness emitted non-fatal esbuild `import.meta`/CJS
and macOS sandbox-extension diagnostics; the command exited 0.

Ticket 21 local acceptance and its record are closed on this candidate. The
worktree remains uncommitted. No Git remote is configured, so remote-main
freshness and PR integration are unverified; no production Provider, paid API,
or real credential was used.
