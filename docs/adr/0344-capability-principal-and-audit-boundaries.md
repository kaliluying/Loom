# ADR 0344: Capability, Principal, and audit boundaries

- Status: Accepted for design
- Date: 2026-10-29

## Context

Processes with different trust levels call Host capabilities, so one broad
grant covering files, network, and credentials would let one capability stand
in for another. Audit data must explain decisions without retaining secrets.

## Decision

The Python Host will authorize every system-affecting action through a
Capability model. File, Shell, MCP, plugin, browser, network, Provider Secret,
user credential, and MCP credential access are distinct capabilities even when
they share implementation machinery. Network and credential capabilities are
never inferred from a file grant or a generic network grant. A Capability Grant
is evaluated together with the caller's Principal, Session, project scope,
capability class, and Host policy.

Electron Main, Node Agent Runtime, built-in Host modules, Third-Party Plugins,
and MCP Servers have distinct Principals with explicit capability ceilings.
Built-in Python modules may call controlled operating-system APIs directly, but
they still enter through the same path, scope, permission, and audit rules.

High-risk decisions and side effects create structured Audit Events. Audit data
contains the Principal, Session and ToolCall identity, capability, scope,
decision, redacted argument summary, safe path summary, hashes, and result
status. It must not retain tokens, cookies, secrets, full authentication
headers, or unbounded sensitive output.

## Consequences

- Adding a new tool does not implicitly grant it access to credentials or the
  network.
- A compromised or misconfigured extension cannot claim the identity of the
  Electron client by copying a Session ID.
- Trusted built-in modules avoid unnecessary process overhead without bypassing
  the Host security boundary.
- Audit records remain useful for recovery and investigation without becoming a
  second secret store or transcript copy.

## Current implementation boundary

The first development slice authenticates only the trusted Electron Main client
with a per-process bootstrap token, and supports Session-scoped `workspace.read`
only. Third-party Principal delegation, grant revocation, capability ceilings
for extensions, and structured high-risk audit decisions remain design work
for later slices. The current `tool.succeeded` event is a lifecycle event, not
proof that the full Audit Event contract is implemented.
