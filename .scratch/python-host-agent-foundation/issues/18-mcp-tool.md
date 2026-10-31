# 18: Invoke one MCP tool with its own Principal and supervised lifecycle

**What to build:** A Turn invokes a fixture MCP tool through Host admission and receives a bounded result, while disable or cancellation stops owned work.

Blocked by: 10, 16

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Launch the fixture MCP server out of process, validate its protocol input, and assign a distinct Principal and explicit capability ceiling.
- [x] Keep connection configuration, MCP credential purpose, network access, tool admission, and audit under Host policy.
- [x] Demonstrate successful tool invocation, malformed output, denied capability, timeout, connection failure, and restart recovery without automatic effect replay.
- [x] Disable, project switch, Host shutdown, and cancellation close streams and terminate owned processes according to documented lifecycle.
- [x] Use the real existing MCP integration path and one artificial server; third-party credentials and production servers are excluded.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented end-to-end MCP server management and MCP tool admission in Python Host and Electron desktop runtime. Added Host schema v12 with `mcp_servers` table and RPCs (`ListMcpServers`, `GetMcpServer`, `SetMcpServer`, `DeleteMcpServer`, `AdmitMcpTool`). Enforced principal ceiling for MCP servers (`mcp:<serverId>`) allowing only `mcp` credentials via `credentials.mcp` and forbidding user credentials and browser actions. Added Host admission for MCP tool calls requiring `mcp.call` capability with idempotency and audit events (`audit.mcp.call`, `audit.mcp.denied`). Wired `PythonHostAgent` to query `userMcp.toolsForProject`, admit calls via `client.admitMcpTool`, invoke `userMcp.callTool`, store oversized outputs as artifacts, and cancel owned MCP session calls on turn cancel/dispose. Added comprehensive Python unit tests (`test_mcp_capability.py`) and Desktop integration tests (`python-host-mcp.test.mjs`).
