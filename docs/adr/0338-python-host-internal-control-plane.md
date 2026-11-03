# ADR 0338: Protobuf and gRPC for the Python Host control plane

- Status: Accepted for design
- Date: 2026-10-29

## Context

The Python Host's internal protocol was stdio NDJSON JSON-RPC. Its dynamically
typed contracts make streaming, cancellation, backpressure, and schema
evolution hard to guarantee, while the Host must remain the sole writer of
durable state and stay reachable only by Electron Main.

## Decision

The Python Host will expose a typed Protobuf/gRPC Internal Control Plane instead of using stdio NDJSON JSON-RPC as its long-term internal protocol. Electron Main is the only Trusted Host Client; it connects over Unix Domain Sockets on macOS/Linux and Named Pipes on Windows. The Host remains the sole writer of durable state, including SQLite. Node Agent Runtime and Renderer access Host capabilities through Electron Main, while plugins and external tools use the Extension Plane through MCP or the Plugin SDK. Remote Host access is outside this product scope and the Local Host trust boundary.

## Considered Options

- **stdio NDJSON JSON-RPC**: retained only as a compatibility or migration adapter; rejected as the target because core contracts, streaming, cancellation, backpressure, and schema evolution would remain dynamically typed.
- **MCP**: retained for the Extension Plane; rejected as the Host control protocol because its tools/resources/prompts model does not express Host lifecycle, durable sessions, permissions, recovery, or persistence ownership.
- **WebSocket JSON-RPC**: not used; it would combine network and local trust assumptions at the privileged boundary.

## Consequences

- Protobuf schemas become the source of truth for cross-language Host contracts.
- Unary RPCs cover commands and queries; typed streaming RPCs cover Host events and long-running Agent activity, with explicit cancellation and snapshot/recovery operations.
- Local operating-system IPC provides the default security boundary; no LAN-facing Host port is required.
- The protocol is transport-independent enough to support a future remote adapter without making remote access part of the Local Host security model.
- A compatibility adapter may be needed during migration, but it must not create a second SQLite writer or a second permission implementation.
