# 08: Renderer Chat Transcript Virtualization and Lazy Heavy Chunks

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: done

**What to build:** Keep desktop chat rendering responsive on arbitrarily long conversations by introducing window virtualization with `ResizeObserver`-cached item heights, batching streaming token updates per animation frame confined to the active trailing block, and lazy-loading heavy visualization and syntax-highlighting chunks (Mermaid, Shiki language grammars, Cytoscape) on demand.

## Acceptance criteria

- [x] Chat transcript virtualizes rendered items using cached heights updated via `ResizeObserver`, keeping mounted DOM node count bounded regardless of total message count.
- [x] Scroll anchoring, jump-to-message, search highlights, and user-initiated auto-scroll pause/resume remain intact with virtualized rendering.
- [x] Streaming token deltas batch via `requestAnimationFrame` and update only the active trailing block; settled prior blocks remain memoized and do not re-render per token.
- [x] Mermaid, Shiki language grammars, and Cytoscape are dynamically imported on demand and excluded from the eager initial render chunk.
- [x] Existing chat streaming layout, link performance, and transcript tests pass; new tests cover bounded rendering, streaming batching, and lazy chunk boundaries (without running `verify:ui:*`).

## Comments

- **Merged:** `kaliluying/loom-t08-renderer` (`6da0e499662834900386b2158f5bb9eb3ad23b71`) -> `feat/loom-100x-performance` merge commit `3ff517b527c1153aa461c5d59217e517d0608cdc`.
- **Key improvements:**
  - `Markdown` chunk size reduced: `842.56 kB -> 697.00 kB`.
  - Window virtualization with `ResizeObserver` height cache, `rAF` streaming frame batcher, and lazy dynamic imports for Mermaid, Cytoscape, and Shiki core/engine/langs.
- **Verification:**
  - Worker branch reported 11 new tests and 4124 desktop unit tests passed (note: 11 Electron-dependent tests require an environment with the Electron binary installed).
  - Integration branch: `pnpm --filter @loom/desktop... build` passed (`Markdown-MjFAvid7.js`: `697.00 kB`).
  - `node --test apps/desktop/test/transcript-virtualizer.test.mjs apps/desktop/test/streaming-batching-and-lazy-chunks.test.mjs`: 11/11 passed (1.3s).
  - `node --test scripts/perf/harness.test.mjs`: 7/7 passed (1.3s).
  - `pnpm check:architecture`: passed (17 new source files, none > 800 LOC).
  - `pnpm lint:biome`: passed (1257 files, 0 issues).
