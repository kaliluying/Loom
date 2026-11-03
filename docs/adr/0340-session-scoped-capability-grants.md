# ADR 0340: Session-scoped capability grants

- Status: Accepted for design
- Date: 2026-10-29

## Context

Users repeat low-risk operations in a trusted session, but renderer memory is
not a permission store, and an approval must not leak into another session or
project or override Host policy.

## Decision

The Host will persist Capability Grants at Session scope, bound to the Session's project and to an explicit tool or capability class. A grant remains effective across Turns and Host/UI reloads until it is revoked or the Session is deleted, but it never applies to another Session or project. Host policy remains authoritative: a Session grant cannot bypass capability restrictions, high-risk tool rules, path boundaries, plugin/MCP policy, or explicit destructive-operation safeguards. There is no implicit application-wide permanent approval.

## Consequences

- Repeated low-risk operations in one trusted Session do not require repeated prompts.
- A grant cannot silently follow a user into another project or conversation.
- The Host can audit, revoke, and re-evaluate grants without trusting renderer memory.
- High-risk capabilities still require their own explicit policy and may remain per-call even when a Session has other grants.
