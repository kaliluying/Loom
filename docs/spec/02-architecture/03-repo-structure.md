# 03. Repo Structure

## 1. Workspace layout

The pnpm workspace owns application and documentation packages (`apps/*`,
`packages/*`, and `docs`).

```text
PI-Desktop/
├── apps/
│ ├── desktop/                # Electron product shell
│ │ ├── electron/
│ │ │ ├── main/               # main process, one module per concern
│ │ │ ├── preload/            # renderer and plugin-panel preloads
│ │ │ └── shared/             # code both main and preload import
│ │ ├── src/                  # React renderer
│ │ │ ├── components/         # UI; settings/, workpanel/, plugins/, extensions/
│ │ │ ├── hooks/              # React hooks
│ │ │ ├── lib/                # framework-free renderer logic and the IPC client
│ │ │ ├── pages/              # routed destinations
│ │ │ ├── stores/             # zustand app store
│ │ │ ├── styles/             # CSS split by surface; tokens.css is the design system
│ │ │ └── assets/             # fonts and brand art
│ │ ├── test/                 # node --test suites (*.test.mjs) and helpers/
│ │ ├── resources/            # packaged extraResources: skills/, plugins/, models.dev/, gen-ui/
│ │ ├── build/                # icons and macOS entitlements for electron-builder
│ │ ├── index.html
│ │ ├── electron.vite.config.ts
│ │ └── package.json          # also holds the electron-builder config
│ └── node-host/              # only privileged Local Host and SQLite owner
├── packages/
│ ├── shared/                 # IPC/protocol contracts, error codes, changelog
│ ├── i18n/                   # shipped UI catalogs plus locale helpers
│ ├── agent-runtime/          # pi sidecar and runtime wrapper (bundled into the app)
│ ├── agent-host/             # local Agent Host: admission, queue, approvals, event log
│ ├── host-runtime/           # Electron-independent runtime: stdio transports, supervisor, turn lifecycle
│ ├── plugin-sdk/             # plugin author types and validators
│ ├── plugin-devkit/          # pi-plugin CLI: scaffold, check, pack, publish
│ ├── host-protocol/         # Protobuf contract for local Host gRPC
│ ├── voice/                  # Optional Electron host integration, including Live Work
│ └── voice-runtime/          # Transcription and Live audio wire/PCM logic
├── examples/
│ ├── plugins/                # hello, ui-slots-lab, and fetch-redirect sample plugins
│ └── fixtures/sample-project # workspace fixture for E2E scenarios
├── docs/                     # documentation and the English source of truth
│ ├── spec/                   # numbered specification domains (see spec/README.md)
│ ├── adr/                    # architecture decision records
│ ├── guide/                  # user-facing quick guide
│ ├── zh-CN/                  # path-for-path Chinese mirror of spec/ and guide/
│ ├── public/                 # static assets used by guides & READMEs
│ └── scripts/                # docs checks (check-locales.mjs, check-docs.mjs)
├── scripts/                  # repository automation (see scripts/README.md)
├── .github/                  # CI and release workflows, issue templates
├── AGENTS.md                 # mandatory rules for AI coding agents
├── package.json              # root scripts, pnpm workspace
├── pnpm-workspace.yaml
└── README.md · README.en.md
```

## Split-domain facades

Large entry points remain compatibility facades while their implementation is
owned by domain modules. Electron main wires `ipc/`, `runtime/`, `bootstrap/`,
and `services/`; renderer page entry points delegate to `features/app`,
`features/plugins`, and `features/settings`; and Node Host services delegate
to focused store, tool, and domain modules. The shared
`types.ts` entry point re-exports the domain files under `shared/src/types/`.

The facade paths preserve existing imports and public contracts. New logic
belongs in the domain module that owns its state or process boundary.

Source budgets are reported and enforced by
[`scripts/check-architecture.mjs`](../../architecture/README.md). Its
allowlist records only existing extraction debt with a reason.

## 2. Package responsibilities

### `apps/desktop`
Product entry:
- Electron lifecycle, windows, tray, application menu
- IPC surface between renderer and main
- Node Host and sidecar process supervision
- plugin runtime, panels, and views
- packaging configuration

### `apps/node-host`
Node Local Host (`utilityProcess` + `node:sqlite` + `@grpc/grpc-js`, ADR 0351):
- only Local Host implementation, owning tools, permissions, plugins, audit and persistence
- opens existing `python-host/host.sqlite` in place for data compatibility

### `packages/agent-runtime`
Node wrapper over pi:
- model bootstrap
- agent turn control
- event normalization
- host tool bridge client

### `packages/shared`
Cross-boundary contracts:
- IPC channel names
- DTO types, split by domain under `src/types/` and re-exported from `types.ts`
- error codes
- protocol versioning
- changelog entries surfaced in the app

### `packages/i18n`
- English source catalog and shipped translated catalogs
- locale registry and resolution helpers
- message ID conventions

### `packages/plugin-sdk`
- manifest types
- host API types
- validators

### `packages/plugin-devkit`
- `pi-plugin` CLI used by plugin authors and the marketplace publish flow
- template scaffolding, manifest check, package, publish

## 3. Runtime data (not in git)

`PI_DESKTOP_DATA_DIR` overrides the default location: `~/.pi-desktop` for a
packaged installation, `~/.pi-desktop-dev` for a development build, which is
how `pnpm dev` runs beside the packaged app (D599).

```text
~/.pi-desktop/
 ├── python-host/
│   ├── host.sqlite         # Node Host SQLite database; legacy directory name retained for compatibility
 │   └── secrets/            # encrypted credential blobs and machine key
 ├── attachments/            # content-addressed prompt attachment blobs (main)
 ├── scratch/<sessionId>/    # session-scoped temporary files
 ├── logs/
 │    ├── app/<category>.log
 │    ├── host/<category>.log
 │    └── agent/<category>.log
 ├── cache/
 ├── plugins/
 │    ├── installed/
 │    ├── data/
 │    ├── logs/
 │    ├── cache/
 │    ├── market/             # catalog and downloaded packages
 │    └── registry.json
 ├── window-state.json       # last main-window bounds (main)
 └── close-behavior.json     # persisted close-to-tray choice (main)
```

## 4. Naming conventions

| Object | Convention |
|---|---|
| JS packages | `@pi-desktop/*` |
| IPC channels | `pi-desktop/<domain>/<action>` |
| i18n keys | `domain.section.key` |
| Plugin IDs | reverse-domain style |
| Main-process modules | one file per concern under `electron/main/`; `index.ts` wires them |
| Renderer tests | `apps/desktop/test/<subject>.test.mjs`, never beside the source |
