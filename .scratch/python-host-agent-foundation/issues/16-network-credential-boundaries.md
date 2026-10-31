# 16: Authorize outbound requests and purpose-bound credentials separately

**What to build:** A trusted capability request can access an allowed local network fixture with its permitted credential purpose while unauthorized access is refused.

Blocked by: 02

Status: resolved
Execution: completed
Resolution: implemented-and-verified

- [x] Network access, user credentials, MCP credentials, and Provider Secrets have distinct capability decisions and Principal ceilings.
- [x] Reuse existing destination and redirect policy; file access or a generic network grant cannot release a credential or authorize another destination.
- [x] Exercise allow, deny, redirect refusal, revoke, timeout, and cancellation through the trusted Main client and actual local fixture service.
- [x] Restart preserves permitted references without placing credentials in durable request payloads, audit records, events, or errors.
- [x] Use artificial credentials and fixtures only; this ticket adds no new remote product endpoint or credential acquisition flow.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
- 2026-10-31: Implemented separate authorization for network requests and purpose-bound credentials. Added capabilities `network.outbound`, `credentials.user`, and `credentials.mcp` with principal ceilings (`electron-main` and `agent-runtime`). Added SQLite schema version 11 with `credentials` table storing encrypted secrets via `SecretStore`. Implemented gRPC RPCs (`SetCredential`, `GetCredential`, `DeleteCredential`, `ListCredentials`, `ResolveCredential`, `ExecuteNetworkRequest`) with destination filtering against `allowed_destinations`, cloud metadata refusal, redirect policies (`follow`, `error`, `manual`) with hop limits and cross-origin credential stripping, timeout and cancellation handling, and redacted audit logging (`audit.network.request` and `audit.credential.resolved` storing length/hash only). Added Python unit tests (`test_network_credentials.py`, 4/4 passing) and Desktop integration tests (`python-host-network-credentials.test.mjs`, 1/1 passing with all 16 scenarios verified). Verified with 199 Python tests passing, Desktop typecheck clean, and agent policy in sync.
