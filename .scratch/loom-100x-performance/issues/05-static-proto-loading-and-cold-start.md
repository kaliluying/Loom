# 05: Static Proto Descriptor Precompilation for Cold Start

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: done

**What to build:** Eliminate synchronous runtime `.proto` parsing from both Local Host and Trusted Host Client startup paths by precompiling static protobuf descriptors during the build, shrinking cold-start readiness time while maintaining exact gRPC v1 wire compatibility.

## Acceptance criteria

- [x] Build pipeline generates static protobuf descriptor artifacts from the canonical `agent_host/v1` proto definitions (checked or deterministically regenerated without manual editing drift).
- [x] Local Host gRPC server and Trusted Host Client load precompiled descriptors instead of invoking synchronous `protoLoader.loadSync()` at runtime.
- [x] Wire compatibility tests verify identical RPC service names, method signatures, field defaults, and error handling across Local Host and Trusted Host Client.
- [x] Cold-start benchmark (`bench:host-baseline`) shows reduced median and P95 readiness latency compared to Ticket 01 baseline, with zero regressions in existing Local Host and desktop client tests.

## Comments

- **Merged:** `kaliluying/loom-t05-proto` (`8394f4b346e855422a880465bf36daf92cb0ba8b`) -> `feat/loom-100x-performance` merge commit `a19ef82372645d2ff8a5b9dcdfabd9b8c8c9ba55`.
- **Key improvements:**
  - Descriptor load latency: `18.29ms -> 6.99ms`.
  - Hotspot ratchet: `apps/desktop/electron/main/local-host-client.ts` reduced `1738 -> 1716 LOC`.
- **Verification:**
  - Worker branch reported `host-protocol` 2/2, `node-host` 124/124, `desktop local-host` 65/65 passed.
  - Integration branch: `pnpm install --offline --frozen-lockfile`, `pnpm --filter @loom/host-protocol build`, `pnpm --filter @loom/node-host build`, `pnpm --filter @loom/node-host test` (132/132 passed, 45.4s), `pnpm check:architecture` (passed, 12 new source files), and `pnpm lint:biome` (1255 files, 0 issues).
