# Parity Ledger: Python Host Normal Desktop Integration (Ticket 29)

This ledger maps retained, in-scope Host responsibilities and public desktop/SDK contracts to their owning tickets (01–28) and automated acceptance suites. It explicitly delineates the out-of-scope capabilities deferred to subsequent tickets (30–38).

## 1. Retained In-Scope Host Responsibilities & Public Desktop/SDK Contracts

| Index | Host Responsibility / Public Contract | Owning Ticket | Executable Acceptance Evidence |
| :--- | :--- | :--- | :--- |
| 1 | Session permissions, approval replay, interactive confirmations | Ticket 01 (`01-retry-safe-session-approval.md`) | `apps/desktop/test/python-project-group-wire.test.mjs`, `apps/python-host/tests/test_permissions.py` |
| 2 | Read turn & audit log revocation | Ticket 02 (`02-revoke-read-audit.md`) | `apps/python-host/tests/test_audit.py` |
| 3 | Bounded recovery & turn replay | Ticket 03 (`03-bounded-recovery.md`) | `apps/python-host/tests/test_recovery.py` |
| 4 | Complete root turn execution & message streaming | Ticket 04 (`04-complete-root-turn.md`) | `apps/python-host/tests/test_turns.py` |
| 5 | Lease restart fencing & mutual exclusion | Ticket 05 (`05-lease-restart-fencing.md`) | `apps/python-host/tests/test_leases.py` |
| 6 | Queued turn cancellation & abort propagation | Ticket 06 (`06-queued-turn-cancellation.md`) | `apps/python-host/tests/test_cancellation.py` |
| 7 | Toolcall execution runtime (read tool) | Ticket 07 (`07-runtime-read-toolcall.md`) | `apps/python-host/tests/test_read_tool.py` |
| 8 | Renderer read turn IPC & event envelopes | Ticket 08 (`08-renderer-read-turn.md`) | `apps/desktop/test/python-read-turn-usage.test.mjs` |
| 9 | Delegated subagent tasks | Ticket 09 (`09-delegated-task.md`) | `apps/python-host/tests/test_delegated_task.py` |
| 10 | Artifact read, streaming & retrieval | Ticket 10 (`10-artifact-read-output.md`) | `apps/python-host/tests/test_artifacts.py` |
| 11 | Write tool (filesystem mutation) | Ticket 11 (`11-write-tool.md`) | `apps/python-host/tests/test_write_tool.py` |
| 12 | Edit tool (apply_patch / file editing) | Ticket 12 (`12-edit-tool.md`) | `apps/python-host/tests/test_edit_tool.py` |
| 13 | Search tools (grep, glob, find) | Ticket 13 (`13-search-tools.md`) | `apps/python-host/tests/test_search_tools.py` |
| 14 | Shell tool & PTY command execution | Ticket 14 (`14-shell-tool.md`) | `apps/desktop/test/python-host-bash.test.mjs` |
| 15 | Provider secrets & LLM model turn execution | Ticket 15 (`15-provider-secret-turn.md`) | `apps/desktop/test/python-host-provider-secret.test.mjs` |
| 16 | Network credentials & outbound boundaries | Ticket 16 (`16-network-credential-boundaries.md`) | `apps/desktop/test/python-host-network-credentials.test.mjs` |
| 17 | Browser automation (CDP capability) | Ticket 17 (`17-browser-capability.md`) | `apps/desktop/test/python-host-browser.test.mjs` |
| 18 | MCP server connection & tool invocation | Ticket 18 (`18-mcp-tool.md`) | `apps/desktop/test/python-host-mcp.test.mjs` |
| 19 | Plugin tool registration & host integration | Ticket 19 (`19-plugin-tool.md`) | `apps/desktop/test/python-host-plugin.test.mjs` |
| 20 | Plugin user lifecycle & permission checks | Ticket 20 (`20-plugin-user-lifecycle.md`) | `apps/desktop/test/python-host-plugin-lifecycle.test.mjs` |
| 21 | Project organization & project groups | Ticket 21 (`21-project-organization.md`) | `apps/desktop/test/python-project-group-wire.test.mjs` |
| 22 | Session organization (CRUD, search, rename, delete) | Ticket 22 (`22-session-organization.md`) | `apps/desktop/test/python-host-session-organization.test.mjs` |
| 23 | Continue context & turn summarization | Ticket 23 (`23-continue-context.md`) | `apps/desktop/test/python-host-continue-context.test.mjs` |
| 24 | Plan checkpoint approval & single-step execution | Ticket 24 (`24-plan-approval.md`) | `apps/desktop/test/python-host-plan-approval.test.mjs` |
| 25 | Scheduled turn execution & startup recovery | Ticket 25 (`25-scheduled-turn.md`) | `apps/desktop/test/python-host-scheduled-turn.test.mjs` |
| 26 | Upgrade Rust DB: Projects & session history | Ticket 26 (`26-upgrade-project-history.md`) | `apps/desktop/test/python-host-upgrade-project-history.test.mjs` |
| 27 | Upgrade Rust DB: Application settings & credentials | Ticket 27 (`27-upgrade-provider-settings.md`) | `apps/desktop/test/python-host-upgrade-provider-settings.test.mjs` |
| 28 | Upgrade Rust DB: MCP configuration & plugin storage | Ticket 28 (`28-upgrade-extension-state.md`) | `apps/desktop/test/python-host-upgrade-extension-state.test.mjs` |
| 29 | Normal desktop boot, IPC routing & clean supervision | Ticket 29 (`29-opt-in-normal-desktop.md`) | `apps/desktop/test/python-host-normal-desktop-opt-in.test.mjs` |

## 2. Explicitly Excluded Responsibilities (Future Slices)

| Scope | Owning Ticket | Description |
| :--- | :--- | :--- |
| Remote SSH & Remote Hosts | Ticket 38 / Future | Retained on Rust host or remote daemon; out of local desktop Python Host scope. |
| macOS Distribution Packaging | Ticket 30 (`30-package-macos.md`) | Bundling Python runtime/wheel in macOS application package. |
| Linux Distribution Packaging | Ticket 31 (`31-package-linux.md`) | Bundling Python runtime on Linux distributions. |
| Windows Control Transport | Ticket 32 (`32-windows-control-transport.md`) | Named pipes / Windows-specific gRPC IPC transport. |
| Windows Read Safety | Ticket 33 (`33-windows-read-safety.md`) | Windows path separator, file locking, and terminal semantics. |
| Windows Distribution Packaging | Ticket 34 (`34-package-windows.md`) | Bundling Python runtime on Windows installers. |
| macOS Default Host Switch | Ticket 35 (`35-default-macos.md`) | Promoting Python Host to default backend on macOS (Resolved). |
| Linux Default Host Switch | Ticket 36 (`36-default-linux.md`) | Promoting Python Host to default backend on Linux (Resolved). |
| Windows Default Host Switch | Ticket 37 (`37-default-windows.md`) | Promoting Python Host to default backend on Windows. |
| Rust Host Retirement | Ticket 38 (`38-retire-rust-host.md`) | Deprecation and removal of the legacy Rust Host process. |
