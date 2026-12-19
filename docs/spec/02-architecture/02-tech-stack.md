# 02. Tech Stack

## 1. Stack table

| Layer | Tech | Baseline | Notes |
|---|---|---|---|
| Desktop shell | Electron | latest stable (pin at impl) | app shell |
| UI | React 19 + TypeScript | modern stable | English-first UI |
| Bundler | electron-vite / Vite | stable | multi-entry build |
| Styling | Tailwind CSS 4 | stable | utility-first |
| State | Zustand | stable | UI state |
| Host backend | **Python** (default) / **Node** (opt-in) | Python 3.10+ (`uv.lock`); Node `utilityProcess` (`apps/node-host`, ADR 0349) | tools/plugins/permissions/persistence adapters |
| Host RPC | authenticated local gRPC | Protobuf contract in `packages/host-protocol` (`@grpc/grpc-js` / `grpcio`) | Electron main ↔ Local Host |
| Agent engine | `@earendil-works/pi-agent-core` | 1.9.0 | agent loop |
| Model API | `@earendil-works/pi-ai` | 1.9.0 | provider adapters, OAuth, and stream handling |
| Model catalog | models.dev + Pi Providers/Models | bundled models.dev + pinned Pi 1.9.0 | models.dev chat metadata; Pi account IDs, wire capabilities, and typed operations |

> models.dev owns published chat metadata; pi-ai owns transports and auth.
> Host persists Desktop account rows, credentials, and explicit binding overrides.
> Agent Runtime owns desktop context projection and checkpoint compaction. The
> transitional pi-coding-agent dependency is confined to native Pi session
> continuation and the trusted-extension compatibility shim; it is not the
> desktop agent loop, compaction, or durable session store. See
> [the pi runtime dependency boundary](06-pi-runtime-dependency-boundary.md).

| Node runtime | Node.js | `>= 22.19` | pi requirement |
| DB | SQLite | Python `sqlite3` / Node `node:sqlite` (v21) | sessions/settings |
| Packaging | electron-builder | stable | macOS arm64 and Intel x64, and Linux x64 and arm64 release lanes |
| Package manager | pnpm | 12.26.0 | JS monorepo |
| Lint/test | Biome + Vitest + Node tests + pytest | locked workspace tools | JS and Python Host quality |
| Schema (TS) | typebox | frozen (D011) | shared contracts |
| i18n | i18next + react-i18next | frozen (D012) | English source locale |

## 2. Language policy in engineering

- Product strings: English source
- Specs/ADRs: English primary
- Code identifiers: English
- Commits/issues/PRs: English preferred

## 3. Host implementation

Python Host remains the default local privileged Host on supported macOS/Linux
builds, owning SQLite, workspace capabilities, permissions, plugins, and host
RPC. ADR 0349 adds an opt-in Node.js Local Host (`apps/node-host`, selected via
`LOOM_HOST_LAUNCHER=node`) running inside a dedicated Electron `utilityProcess` over
`node:sqlite` and `@grpc/grpc-js` on the same gRPC v1 and SQLite v21 contract.
The Rust Host was retired by ADR 0347, and ADR 0348 stops importing its data.
The current application opens only `python-host/host.sqlite`; a data-root
`pi.sqlite` and legacy transcripts are ignored and kept intact. Existing Python
Host schemas upgrade in place to v21.

## 4. Why keep pi in Node/TS

- mature multi-provider support
- existing agent event model
- skills/extensions ecosystem leverage
- avoid rewriting agent framework

## 5. Dependency boundaries

### Allowed
- official pi packages
- mainstream Electron/React ecosystem
- Python Host for filesystem, process, SQLite, and RPC capabilities

### Careful
- heavy native node addons
- multiple competing RPC frameworks
- large editor stacks too early (Monaco)

### Not in MVP
- remote gateway frameworks
- marketplace backend
- custom LLM provider SDK replacing pi-ai

### Production packaging boundary

- Renderer-only libraries are development/build dependencies because Vite
  bundles their runtime code and lazy assets into `out/renderer`.
- Electron Main bundles pure JavaScript workspace packages into its build output.
- `Resources/agent-runtime/sidecar.js` is the only independent pi sidecar
  bundle. The complete `@pi-desktop/agent-runtime` package tree must not be
  copied into ASAR as a second runtime.
- The desktop package has no interactive PTY dependency. Agent Bash remains a
  non-interactive runtime capability owned by the agent sidecar.
- Dependency source maps, tests, examples, and declarations are build inputs,
  not release assets. License and notice files remain distributable.
- Lazy renderer capabilities such as Mermaid, KaTeX, and Shiki remain local
  assets; package-size optimization must not introduce runtime CDN fetches.

## 6. Build matrix (MVP)

- JS workspace build (`pnpm`)
- Python Host environment and tests (`uv sync`, `pytest`)
- integration smoke (`pnpm dev` boots all layers)
