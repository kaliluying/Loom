# 07. Node Local Host

- Status: Current architecture
- Decision: [ADR 0351](../../adr/0351-retire-python-host.md)
- Historical introduction: [ADR 0349](../../adr/0349-node-local-host-utility-process.md), superseded for runtime selection by ADR 0351

## 1. Ownership and process boundary

Node Local Host in apps/node-host is the only shipped Local Host. Electron Main remains a thin orchestrator and supervises the Host in an Electron utilityProcess. Renderer and Agent Runtime do not open SQLite or perform privileged Host filesystem operations.

Node Local Host owns authenticated local gRPC, SQLite persistence and schema upgrades, host capabilities, permissions, plugin host services, and local filesystem operations. It must preserve the existing permission, path-containment, locking, transaction, audit, and failure behavior.

## 2. Existing database compatibility

The existing database remains at python-host/host.sqlite. Node Local Host opens that path in place and upgrades supported schemas there. The python-host directory name is retained solely for existing user data compatibility; it does not select or require a Python runtime.

Do not copy, rename, or delete the database as part of Host retirement. A failed or unsupported schema upgrade must preserve the source database and report the failure. Native Pi conversation JSONL remains owned by the Agent Runtime and is not mirrored into Host SQLite.

## 3. Bootstrap and security

Electron Main launches the Node Host utility entry, passes the socket, database, and protocol locations, and transfers the bootstrap token over the private utilityProcess message channel. The token is not placed in process arguments or environment variables. The Host serves only over its private local socket and authenticates HostControl RPCs.

The Host validates private state paths, rejects symlink substitutions, and uses non-blocking advisory locks for the socket and resolved database. SQLite mutations that update related state remain transactional. Main owns process supervision and user-facing startup status; it does not implement Host storage behavior.

## 4. Retirement boundary

Current desktop packages, CI, and operational instructions contain no Python Host runtime, launcher, fallback, or parity acceptance path. Python Host source and migration-era ADRs may remain as historical records but are not supported runtime options. ADR 0349 records the earlier staged plan and is superseded by ADR 0351.

## 5. Validation

Node Host build, typecheck, and unit/process tests run through the @loom/node-host workspace package. The desktop packaging footprint test verifies the packaged Node Host entry and protocol resources and rejects retired Python Host bundle paths. Documentation and policy checks are pnpm docs:check and pnpm check:agent-policy.
