# Node Local Host (`apps/node-host`)

`apps/node-host` is the TypeScript/Node.js Local Host implementation introduced
by [ADR 0349](../../docs/adr/0349-node-local-host-utility-process.md). During
migration, Python Host (`apps/python-host`) remains the production default
while Node Host runs opt-in via Electron `utilityProcess` or `host-control-launcher`
on isolated profiles.

## Integration checkpoint

The migration branch consolidates the reviewed implementations for leases,
queues, history, Tasks, Plans, scheduled runs, Artifacts, workspace tools,
Shell, network/Browser admission, MCP, and extension documents. This is an
opt-in development checkpoint, not release parity or a default-Host switch.
`scripts/e2e/host-control-coverage.json` records remaining RPC coverage gaps.
In particular, skill removal, enablement, transfer, and import are not yet
implemented by Node Host; Desktop IPC forwarding tests do not establish
those Host methods. Full packaged acceptance and rollback rehearsal remain
required before changing the default or retiring Python Host.

The consolidation retains the reviewed behavior from the following local
worktrees. Shared registration and tests were reconciled in the integration
branch; source worktrees still contain their original drafts and local
environment links and must not be treated as disposable solely from ancestry.

| Source worktree suffix | Incorporated area |
| --- | --- |
| `10-leases` | Turn lease renewal and restart recovery |
| `11-queues` | Queued Turns, pending prompts, and cancellation |
| `12-history` | History, revisions, context, and compaction |
| `13-tasks` | Task collaboration and child leases |
| `14-plans` | Plan state and artifacts |
| `15-scheduled` | Scheduled runs |
| `16-read` | Workspace Read and Artifacts |
| `17-search` | Workspace search and mutations |
| `18-shell` | Shell execution and cancellation |
| `20-network` | Network and Browser admission |
| `21-mcp` | MCP configuration and admission |
| `22-plugins` | Plugin admission and extension documents |

The extension draft's unused `provider.register` and `provider.oauth` grants
are intentionally not registered. This checkpoint does not implement the
remaining Skills mutations listed above. The original migration plan and
ticket ledger remain in the separate `docs/node-host-migration` worktree.

## Responsibilities

- Owns `python-host/host.sqlite` (SQLite v21 via `node:sqlite`) exclusively when
  selected at Main startup.
- Serves authenticated `agent_host.v1.HostControl` gRPC over a private `0600`
  Unix domain socket inside an owner-only `0700` state directory.
- Enforces non-blocking advisory lockfiles (`<socket>.lock`, `<resolved_db>.lock`),
  symlink/path safety, stale socket reclamation, constant-time bootstrap token
  verification (`x-pi-host-token`), and atomic Session/Event/Idempotency commits.
- Implements generation-bound Turn lease renewal and explicit reconnect through
  the existing Main client. Both rotate the token atomically with their event;
  expired leases and Host restart interrupt active Turns and Tasks durably.
  Reconnect cannot adopt interrupted work; a new Turn must be admitted.
- Persists editable pending prompts in `turn_queue` separately from durable
  root Turns in `turns`; queued Turns remain dormant after restart until Main
  explicitly dispatches them. Cancellation is fenced by the Turn lease; a
  cancelled result atomically fences child Tasks that already accepted the
  parent cancellation request.

## History ownership

The existing Host module registry provides import, fork, revisions, message
rewrite/truncation, search context, usage history, and idempotent compaction
persistence. Revision activation preserves the canonical prefix before the
selected user message. Rewrites preserve the supplied order. They invalidate
compactions whose canonical prefix changed, even when the anchor ID remains
present.

Native Pi JSONL stays authoritative in the Agent Runtime sidecar. Main routes
native-pi: continuation to that sidecar; Node Host does not mirror native
history into SQLite.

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

The focused lease/recovery gate uses the production Main client, a controlled
clock, and real disposable Node and Python Host processes (including SIGKILL
and reopening a Python-written database with Node):

```bash
pnpm --filter @loom/desktop^... build
node --test apps/node-host/test/turn-lease-recovery.test.mjs
```

It reuses `apps/python-host/.venv/bin/python` and leaves synthetic databases in
the worktree's ignored `.artifacts/lease-*` directories. No Provider or user
Profile is used.

The focused history gate is `node --test apps/node-host/test/history-context.test.mjs`.
It compares Node/Python history contracts and ISO week boundaries, restarts a
real Host around compaction, and continues native Pi sessions through the
production sidecar transport with a loopback-only model fixture.
