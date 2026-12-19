# ADR 0341: Separate Host capabilities from Agent Runtime orchestration

- Status: Accepted for design; Python-only implementation ownership superseded in part by ADR 0350
- Date: 2026-10-29

## Context

Mixing privileged system capabilities with the model-driven Agent Loop would
put permissions, persistence, and process lifecycle behind changing provider
code, and would let plugins or MCP servers create a second execution path.

## Decision

The active Local Host owns privileged capabilities, durable state, permissions, process supervision, MCP/plugin lifecycle, and recovery (Node by default, Python rollback per ADR 0350). The Node Agent Runtime remains the Agent Loop boundary: it owns Pi integration, model Provider calls, context assembly, model streaming, and translation of Agent events into typed Host requests. All system-affecting tools go through the active Local Host, while Third-Party Plugins and external MCP integrations run out of process by default. Built-in trusted modules may run in process but cannot bypass Host policy. Host implementations are split by domain ownership rather than a generic service/controller layering.

## Consequences

- Provider and Agent Loop changes do not require expanding the privileged Host boundary.
- All system side effects have one permission, audit, resource, and recovery path.
- MCP and plugin processes have one lifecycle owner and cannot create a second tool-execution path.
- The Agent Runtime remains a logical caller through Electron Main, not a direct Host transport client or a second persistence or permission owner.
- Domain modules can be tested against the same state-machine boundaries exposed by the gRPC contract.
