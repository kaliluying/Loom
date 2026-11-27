# Python Host Agent Foundation

Status: Implementation in progress.

[Specification](spec.md) | [Execution and test seams](../../docs-archive/plan/python-host-implementation.md)

Each ticket retains its triage `Status:`. `Execution:` records pending, active,
or blocked work; `Resolution: resolved` is written only after acceptance and
verification evidence are recorded under `## Comments`. Dependencies are
unblocked only by resolved tickets.

No ticket is resolved by publication or by passing an earlier slice.

| ID | Ticket | Blocked by |
| --- | --- | --- |
| 01 | [Recover Session creation and Read approval after response loss](issues/01-retry-safe-session-approval.md) | none |
| 02 | [Revoke Read access and inspect safe Audit Events](issues/02-revoke-read-audit.md) | none |
| 03 | [Recover a slow event subscriber without losing authoritative state](issues/03-bounded-recovery.md) | none |
| 04 | [Run and commit one no-tool Turn through the real Agent Runtime](issues/04-complete-root-turn.md) | 01 |
| 05 | [Fence stale Runtime owners across disconnect and restart](issues/05-lease-restart-fencing.md) | 04 |
| 06 | [Queue root requests and cancel an owned Turn](issues/06-queued-turn-cancellation.md) | 05 |
| 07 | [Execute a Runtime-requested Read through Host admission](issues/07-runtime-read-toolcall.md) | 02, 05 |
| 08 | [Complete a permissioned Read Turn from an isolated desktop window](issues/08-renderer-read-turn.md) | 03, 06, 07 |
| 09 | [Run and cancel one delegated Task owned by a Turn](issues/09-delegated-task.md) | 06, 07 |
| 10 | [Retrieve a large Read result as an immutable Artifact](issues/10-artifact-read-output.md) | 07 |
| 11 | [Write one workspace file without duplicating an uncertain effect](issues/11-write-tool.md) | 08, 10 |
| 12 | [Apply a guarded Edit and preserve concurrent user changes](issues/12-edit-tool.md) | 11 |
| 13 | [Search an authorized workspace with Glob and Grep](issues/13-search-tools.md) | 10 |
| 14 | [Execute and cancel a supervised Shell ToolCall](issues/14-shell-tool.md) | 08, 10 |
| 15 | [Use a saved Provider configuration without exposing its secret](issues/15-provider-secret-turn.md) | 02, 04 |
| 16 | [Authorize outbound requests and purpose-bound credentials separately](issues/16-network-credential-boundaries.md) | 02 |
| 17 | [Run an authorized browser action through the Host boundary](issues/17-browser-capability.md) | 10, 16 |
| 18 | [Invoke one MCP tool with its own Principal and supervised lifecycle](issues/18-mcp-tool.md) | 10, 16 |
| 19 | [Invoke a third-party plugin tool without inheriting Main authority](issues/19-plugin-tool.md) | 10, 16 |
| 20 | [Preserve plugin commands, panels, enable/disable, and private state](issues/20-plugin-user-lifecycle.md) | 19 |
| 21 | [Persist project groups and enforce their workspace scope](issues/21-project-organization.md) | 01 |
| 22 | [Persist Session organization and history discovery](issues/22-session-organization.md) | 06 |
| 23 | [Continue a persisted conversation and recover its model context](issues/23-continue-context.md) | 08, 22 |
| 24 | [Approve a durable Plan checkpoint and execute it once](issues/24-plan-approval.md) | 12, 14 |
| 25 | [Trigger a scheduled request through normal Turn admission](issues/25-scheduled-turn.md) | 06, 15 |
| 26 | [Upgrade an existing project and conversation without losing data](issues/26-upgrade-project-history.md) | 21, 23 |
| 27 | [Upgrade settings and Provider secret references safely](issues/27-upgrade-provider-settings.md) | 15, 26 |
| 28 | [Upgrade MCP and plugin configuration and private storage](issues/28-upgrade-extension-state.md) | 18, 20, 26 |
| 29 | [Launch the normal desktop on Python behind an explicit development choice](issues/29-opt-in-normal-desktop.md) | 09, 13, 17, 24, 25, 27, 28 |
| 30 | [Launch a macOS package without a developer Python installation](issues/30-package-macos.md) | 08 |
| 31 | [Launch a Linux package with private local Host state](issues/31-package-linux.md) | 08 |
| 32 | [Prove the authenticated Windows Named Pipe control boundary](issues/32-windows-control-transport.md) | none |
| 33 | [Complete a permissioned Read and recovery on Windows](issues/33-windows-read-safety.md) | 01, 02, 03, 32 |
| 34 | [Launch a Windows package with the authenticated local Host](issues/34-package-windows.md) | 08, 33 |
| 35 | [Make Python the default Host on accepted macOS releases](issues/35-default-macos.md) | 29, 30 |
| 36 | [Make Python the default Host on accepted Linux releases](issues/36-default-linux.md) | 29, 31 |
| 37 | [Make Python the default Host on accepted Windows releases](issues/37-default-windows.md) | 29, 34 |
| 38 | [Remove the replaced Rust Host path without orphaning consumers](issues/38-retire-rust-host.md) | 35, 36, 37 |
