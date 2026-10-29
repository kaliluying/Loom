# 16: Authorize outbound requests and purpose-bound credentials separately

**What to build:** A trusted capability request can access an allowed local network fixture with its permitted credential purpose while unauthorized access is refused.

Blocked by: 02

Status: ready-for-agent
Execution: pending
Resolution: unresolved

- [ ] Network access, user credentials, MCP credentials, and Provider Secrets have distinct capability decisions and Principal ceilings.
- [ ] Reuse existing destination and redirect policy; file access or a generic network grant cannot release a credential or authorize another destination.
- [ ] Exercise allow, deny, redirect refusal, revoke, timeout, and cancellation through the trusted Main client and actual local fixture service.
- [ ] Restart preserves permitted references without placing credentials in durable request payloads, audit records, events, or errors.
- [ ] Use artificial credentials and fixtures only; this ticket adds no new remote product endpoint or credential acquisition flow.

## Comments

- 2026-10-29: Published after implementation request and test-seam confirmation.
