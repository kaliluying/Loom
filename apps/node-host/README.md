# Node Local Host (`apps/node-host`)

`apps/node-host` is the TypeScript/Node.js Local Host implementation introduced
by [ADR 0349](../../docs/adr/0349-node-local-host-utility-process.md). During
migration, Python Host (`apps/python-host`) remains the production default
while Node Host runs opt-in via Electron `utilityProcess` or `host-control-launcher`
on isolated profiles.

## Responsibilities

- Owns `python-host/host.sqlite` (SQLite v21 via `node:sqlite`) exclusively when
  selected at Main startup.
- Serves authenticated `agent_host.v1.HostControl` gRPC over a private `0600`
  Unix domain socket inside an owner-only `0700` state directory.
- Enforces non-blocking advisory lockfiles (`<socket>.lock`, `<resolved_db>.lock`),
  symlink/path safety, stale socket reclamation, constant-time bootstrap token
  verification (`x-pi-host-token`), and atomic Session/Event/Idempotency commits.

## Bootstrap Modes

1. **Electron `utilityProcess`**: Spawned from `apps/desktop/out/main/node-host-process.js`
   with `--socket`, `--db`, and `--proto`; receives the 64-hex bootstrap token
   via `process.parentPort` (`{ type: "bootstrap", authToken }`) and signals
   readiness with `{ type: "ready" }` and stdout `READY\n`.
2. **CLI / Test Launcher**: Run `node dist/cli.js --socket <path> --db <path> [--proto <path>]`
   and write `<64-hex-token>\n` to stdin; waits for `READY\n` on stdout.

## Checks

```bash
pnpm --filter @loom/node-host build
pnpm --filter @loom/node-host typecheck
pnpm --filter @loom/node-host test
```
