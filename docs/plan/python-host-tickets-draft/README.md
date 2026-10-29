# Python Host migration: proposed tracer-bullet tickets

Status: Archived planning draft; implementation authorized on 2026-10-29.

Working tracker: [tickets](../../../.scratch/python-host-agent-foundation/README.md).
Date: 2026-10-29
Intended publication status after approval: `ready-for-agent`.

## Basis and boundaries

- Source: [migration specification](../python-host-agent-foundation-spec.md),
  [existing slice plan and evidence](../python-host-vertical-slice.md),
  [domain glossary](../../../GLOSSARY.md), and ADRs 0338-0344 referenced by
  the specification. Current repository contracts take precedence over old
  Loom implementation notes.
- The isolated authenticated Read/recovery slice already exists. It is a
  prerequisite, not a new ticket or a claim that migration is complete.
- Existing slice changes remain uncommitted. Before parallel implementation,
  make that slice available at an agreed, reproducible shared baseline under
  the project's normal authorization rules. These drafts do not authorize
  commits or depend on another worker's private uncommitted checkout.
- This directory holds review copies, one document per proposed ticket. It
  is not a configured local issue tracker. No tracker status, parent issue,
  or native blocking relationship has been changed.
- Tracker and triage configuration are absent. Run
  `/setup-matt-pocock-skills` before publication. A local tracker would receive
  one file per approved ticket using its configured convention; a remote
  tracker would receive one issue per ticket and its real blocking links.
- Numbering is topological. Blocked-by entries are direct prerequisites;
  dependencies inherited through another blocker are omitted. No dependency
  is added merely to serialize work or reserve a worker.
- Existing behavior that needs a separate additional migration slice must be
  identified in the parity ledger and reviewed before treating the eventual
  cutover as ready. The normal-entry ticket is an integration gate, not a
  catch-all implementation ticket for unknown APIs.
- No speculative prefactor is scheduled. Extract a testable ownership seam
  inside the first behavior ticket that actually needs it; do not add a
  separate generic Host framework or a second permission implementation.

## Acceptance applying to every ticket

- Deliver one observable behavior using the real relevant internal wiring.
  Prefer the shared Electron Main / Python Host process scenario, extending
  it with the real Node Runtime where the ticket executes a Turn. Mock only
  external Provider/service or untrusted extension boundaries as needed.
- A boundary-only change is verified at that boundary; do not manufacture UI.
  A changed user-visible workflow uses existing Renderer/Preload/Main surfaces
  and requires its actual user-path evidence, including error/cancel states.
- Preserve authentication, scoped permissions, single-writer ownership,
  redaction, cancellation, and bounded resources in every intermediate slice.
  Do not temporarily enable unsafe capabilities pending a later ticket.
- Keep code and persisted contracts compatible unless this ticket explicitly
  owns an approved migration. Additive protocol changes retain negotiation,
  generated-contract checks, and producers/consumers coverage.
- Use isolated profiles, fixture projects, copied databases, and deterministic
  Provider/service fixtures. Do not use production credentials, paid APIs, or
  the running user's application. Reuse compatible provisioned dependencies.
- Run appropriate regressions and record the tested candidate, base,
  environment, commands, and limitations. Prior slice evidence is not a test
  result for a newly implemented ticket. Update the relevant specs and E2E
  scenarios; create/update ADRs when an accepted boundary actually changes.
- Do not commit, push, publish, merge, or remove user data as a side effect of
  a ticket draft. Implementation follows the repository's isolated-worktree
  and explicit delivery authorization rules.

## Proposed tickets

| # | Ticket | Blocked by |
|---|---|---|
| 01 | [Recover Session creation and Read approval after response loss](01-retry-safe-session-approval.md) | None |
| 02 | [Revoke Read access and inspect safe Audit Events](02-revoke-read-audit.md) | None |
| 03 | [Recover a slow event subscriber without losing authoritative state](03-bounded-recovery.md) | None |
| 04 | [Run and commit one no-tool Turn through the real Agent Runtime](04-complete-root-turn.md) | 01 |
| 05 | [Fence stale Runtime owners across disconnect and restart](05-lease-restart-fencing.md) | 04 |
| 06 | [Queue root requests and cancel an owned Turn](06-queued-turn-cancellation.md) | 05 |
| 07 | [Execute a Runtime-requested Read through Host admission](07-runtime-read-toolcall.md) | 02, 05 |
| 08 | [Complete a permissioned Read Turn from an isolated desktop window](08-renderer-read-turn.md) | 03, 06, 07 |
| 09 | [Run and cancel one delegated Task owned by a Turn](09-delegated-task.md) | 06, 07 |
| 10 | [Retrieve a large Read result as an immutable Artifact](10-artifact-read-output.md) | 07 |
| 11 | [Write one workspace file without duplicating an uncertain effect](11-write-tool.md) | 08, 10 |
| 12 | [Apply a guarded Edit and preserve concurrent user changes](12-edit-tool.md) | 11 |
| 13 | [Search an authorized workspace with Glob and Grep](13-search-tools.md) | 10 |
| 14 | [Execute and cancel a supervised Shell ToolCall](14-shell-tool.md) | 08, 10 |
| 15 | [Use a saved Provider configuration without exposing its secret](15-provider-secret-turn.md) | 02, 04 |
| 16 | [Authorize outbound requests and purpose-bound credentials separately](16-network-credential-boundaries.md) | 02 |
| 17 | [Run an authorized browser action through the Host boundary](17-browser-capability.md) | 10, 16 |
| 18 | [Invoke one MCP tool with its own Principal and supervised lifecycle](18-mcp-tool.md) | 10, 16 |
| 19 | [Invoke a third-party plugin tool without inheriting Main authority](19-plugin-tool.md) | 10, 16 |
| 20 | [Preserve plugin commands, panels, enable/disable, and private state](20-plugin-user-lifecycle.md) | 19 |
| 21 | [Persist project groups and enforce their workspace scope](21-project-organization.md) | 01 |
| 22 | [Persist Session organization and history discovery](22-session-organization.md) | 06 |
| 23 | [Continue a persisted conversation and recover its model context](23-continue-context.md) | 08, 22 |
| 24 | [Approve a durable Plan checkpoint and execute it once](24-plan-approval.md) | 12, 14 |
| 25 | [Trigger a scheduled request through normal Turn admission](25-scheduled-turn.md) | 06, 15 |
| 26 | [Upgrade an existing project and conversation without losing data](26-upgrade-project-history.md) | 21, 23 |
| 27 | [Upgrade settings and Provider secret references safely](27-upgrade-provider-settings.md) | 15, 26 |
| 28 | [Upgrade MCP and plugin configuration and private storage](28-upgrade-extension-state.md) | 18, 20, 26 |
| 29 | [Launch the normal desktop on Python behind an explicit development choice](29-opt-in-normal-desktop.md) | 09, 13, 17, 24, 25, 27, 28 |
| 30 | [Launch a macOS package without a developer Python installation](30-package-macos.md) | 08 |
| 31 | [Launch a Linux package with private local Host state](31-package-linux.md) | 08 |
| 32 | [Prove the authenticated Windows Named Pipe control boundary](32-windows-control-transport.md) | None |
| 33 | [Complete a permissioned Read and recovery on Windows](33-windows-read-safety.md) | 01, 02, 03, 32 |
| 34 | [Launch a Windows package with the authenticated local Host](34-package-windows.md) | 08, 33 |
| 35 | [Make Python the default Host on accepted macOS releases](35-default-macos.md) | 29, 30 |
| 36 | [Make Python the default Host on accepted Linux releases](36-default-linux.md) | 29, 31 |
| 37 | [Make Python the default Host on accepted Windows releases](37-default-windows.md) | 29, 34 |
| 38 | [Remove the replaced Rust Host path without orphaning consumers](38-retire-rust-host.md) | 35, 36, 37 |


## Initial frontier and review

Once the existing slice is available as a shared baseline, tickets 01, 02,
03, and 32 have no ticket blockers. Ticket 32 additionally requires a real
Windows environment; its transport feasibility does not gate Unix development.
Suggested first implementation is 01, followed by the shortest runnable Turn
path. Capability and platform work can proceed independently when their direct
blockers are complete; this is not a single serial queue.

The review asks whether the ticket size fits a fresh context, the direct
blocking edges are necessary, and any named ticket should be merged or split.
Publication waits for that approval and tracker configuration. The main
real-process seam proposed in the source specification remains the default
recommendation; this document does not invent an earlier confirmation.

macOS, Linux, and Windows default cutovers are independent tickets. Windows
transport/Read/package work does not gate the macOS or Linux default selection.
Rust retirement waits for every retained platform to have an accepted replacement.
Deferring or dropping a previously supported platform requires an explicit release
scope decision. Package smoke checks do not replace full platform capability
parity before that platform's cutover.


## Source user-story coverage

This is a planning map, not proof that any ticket has passed acceptance.

| Source story | Proposed tickets |
|---|---|
| 01 | 35, 36, 37, 38 |
| 02 | 08, 29 |
| 03 | 26, 27, 28 |
| 04 | 26, 27, 28 |
| 05 | 01, 21 |
| 06 | 04, 06 |
| 07 | 09 |
| 08 | 06, 07, 09, 11, 14 |
| 09 | 07, 08 |
| 10 | 02 |
| 11 | 01, 02 |
| 12 | 02 |
| 13 | 11, 14, 24 |
| 14 | 07, 11, 12, 13, 33 |
| 15 | 10, 13 |
| 16 | 01, 07, 11 |
| 17 | 01, 07, 11 |
| 18 | 11, 14 |
| 19 | 06, 09, 14, 17, 18, 20 |
| 20 | 03, 08 |
| 21 | 03 |
| 22 | 10 |
| 23 | 05, 09 |
| 24 | 04 |
| 25 | 04 |
| 26 | 11, 14, 15, 16, 17 |
| 27 | 02 |
| 28 | 18, 20 |
| 29 | 18, 19 |
| 30 | 20, 28, 29 |
| 31 | 04, 15 |
| 32 | 07, 11, 14, 18, 19 |
| 33 | 04, 32 |
| 34 | 32, 33 |
| 35 | 05, 14, 30, 31, 34 |
| 36 | 08, 29 |
| 37 | 30, 31, 34 |
| 38 | 29, 38 |
