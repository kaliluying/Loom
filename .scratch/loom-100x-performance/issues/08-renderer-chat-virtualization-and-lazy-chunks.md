# 08: Renderer Chat Transcript Virtualization and Lazy Heavy Chunks

Spec: [spec.md](../spec.md)
Blocked by: 01
Status: ready-for-agent

**What to build:** Keep desktop chat rendering responsive on arbitrarily long conversations by introducing window virtualization with `ResizeObserver`-cached item heights, batching streaming token updates per animation frame confined to the active trailing block, and lazy-loading heavy visualization and syntax-highlighting chunks (Mermaid, Shiki language grammars, Cytoscape) on demand.

## Acceptance criteria

- [ ] Chat transcript virtualizes rendered items using cached heights updated via `ResizeObserver`, keeping mounted DOM node count bounded regardless of total message count.
- [ ] Scroll anchoring, jump-to-message, search highlights, and user-initiated auto-scroll pause/resume remain intact with virtualized rendering.
- [ ] Streaming token deltas batch via `requestAnimationFrame` and update only the active trailing block; settled prior blocks remain memoized and do not re-render per token.
- [ ] Mermaid, Shiki language grammars, and Cytoscape are dynamically imported on demand and excluded from the eager initial render chunk.
- [ ] Existing chat streaming layout, link performance, and transcript tests pass; new tests cover bounded rendering, streaming batching, and lazy chunk boundaries (without running `verify:ui:*`).

## Comments
