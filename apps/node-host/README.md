# Node Local Host (`apps/node-host`)

Node Local Host is the only shipped Host implementation. [ADR 0351](../../docs/adr/0351-retire-python-host.md) retires the Python Host runtime, launcher, fallback, packaging, CI, and parity lane. ADR 0349 remains the historical record of Node Host's staged introduction.

## Responsibilities

Node Host owns authenticated HostControl gRPC, SQLite persistence and schema upgrades, permissions, plugin Host services, and privileged filesystem operations. It runs in Electron `utilityProcess`; Electron Main supervises it and remains a thin orchestrator. The Renderer and Agent Runtime do not open Host SQLite.

The existing database path `python-host/host.sqlite` remains solely for compatibility with user data. Node Host opens and upgrades the database in place. The directory name does not select or require Python. Retirement does not copy, rename, or delete the database. Failed or unsupported schema upgrades must preserve the source database and report the failure.

Native Pi conversation JSONL remains owned by the Agent Runtime and is not mirrored into Host SQLite.

## Bootstrap and security

Electron Main launches the Node Host utility entry and passes the socket, database, and protocol locations. It transfers the bootstrap token over the private utilityProcess message channel, never through process arguments or environment variables. The Host serves only over its private local socket and authenticates HostControl RPCs.

The Host validates private state paths, rejects symlink substitutions, and uses non-blocking advisory locks for the socket and resolved database. Related SQLite mutations remain transactional. Main owns process supervision and user-facing startup status; it does not implement Host storage behavior.

## Checks

```bash
pnpm --filter @loom/node-host build
pnpm --filter @loom/node-host typecheck
pnpm --filter @loom/node-host test
```

Desktop packaging checks are documented in [the release runbook](../../docs/spec/06-delivery/06-release-runbook.md). Documentation and policy gates are `pnpm docs:check` and `pnpm check:agent-policy`.
