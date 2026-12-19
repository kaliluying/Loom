# 01. Architecture

## 1. Overview

The diagram describes normal desktop startup. Node Local Host
(`apps/node-host`) is the only shipped privileged Host and runs in a dedicated
Electron `utilityProcess` over authenticated local gRPC and SQLite (ADR 0351).
It opens the existing `python-host/host.sqlite` database in place; the directory
name is retained for data compatibility and does not select an implementation.

PI-Desktop uses a layered desktop architecture:

```text
┌──────────────────────────────────────────────────────────┐
│ Renderer (React UI, English-first i18n) │
│ - chat / sessions / settings / plugins / command palette│
│ - no Node integration │
└───────────────────────────▲──────────────────────────────┘
 │ preload IPC
┌───────────────────────────┴──────────────────────────────┐
│ Electron Main (thin orchestrator) │
│ - window lifecycle │
│ - IPC routing │
│ - process supervision │
│ - optional loopback MCP control │
└───────────────▲─────────────────────────────▲────────────┘
 │ local RPC │ process bridge
┌───────────────┴──────────────┐ ┌──────────┴────────────┐
│ Node Local Host │ │ Node pi Agent Sidecar │
│ - tools + permissions │ │ - pi-ai │
│ - SQLite persistence │ │ - pi-agent-core │
│ - plugin host services │◄─►│ - turn orchestration │
│ - secrets + local RPC │ │ - provider streaming │
└──────────────────────────────┘
```

## 2. Design principles

1. **UI and privileged runtime are separated**
2. **Node Local Host owns persistence, host capabilities, and approval policy**
3. **pi owns model/agent loop semantics**
4. **Renderer is unprivileged**
5. **All cross-boundary contracts are typed**
6. **English is the product source language**
7. **Plan is a state of the one pi Agent, never a second planner**

## 3. Subsystems

### 3.1 App Shell (Electron)
- windows/menus
- app lifecycle
- fixed-feed update check/download/install lifecycle
- process boot order

Electron Main exclusively owns the update client and fixed GitHub Releases
target. The renderer can request allowlisted operations and render typed state,
but cannot supply a feed URL or access the updater directly. App updates do
not pass through the Node Local Host or the agent sidecar (D120 / ADR 0022).

### 3.2 UI (React)
- session UX
- streaming transcript
- permission cards
- settings
- plugin manager UI
- command palette

### 3.3 Node Local Host
- workspace path enforcement
- builtin tool execution
- permission policy evaluation
- durable session mode resolution (`agent | plan`)
- plan approval records, requests, and atomic Plan → Agent transition
- plugin install/registry/lifecycle services
- sqlite adapters / secure storage glue
- audit logs

### 3.4 Node pi Agent Runtime
- model catalog/provider setup
- `Agent.prompt/abort`
- event normalization from pi events
- tool call requests emitted to Node Local Host
- one-Agent planning state, host-written Plan checkpoint submission, and
  approve/reject execution boundary

### 3.5 Plugin System
- manifest validation
- contribution registry (commands/tools/skills)
- plugin panels
- permission grants

### 3.6 Local MCP control plane

When `PI_DESKTOP_MCP_CONTROL=1` is set, Electron Main starts an optional
Streamable HTTP MCP server on `127.0.0.1`. The server exposes named tools for
the common project/session/Agent/workspace flows and a reviewed catalog of
generic desktop operations. Each call delegates to the same registered main
process IPC handler used by the renderer; it does not create a second
permission or persistence implementation.

The server creates a persistent bearer token and a connection manifest in the
Electron user-data directory. It never binds a non-loopback address, exposes
no secret channels or secret-write provider/OAuth/MCP paths, and does not
expose renderer-only native pickers. Dangerous generic operations and
`session/configure` require `confirm: true` as an agent acknowledgement.
Successful **mutating** project/session calls reuse the existing renderer
session-change event so an external Agent and the visible desktop converge on
the same active state. This is a local automation surface, not the deferred
remote Gateway / WebUI architecture.

## 4. Request path (conversation + tool)

```text
1. UI submits prompt
2. Electron main routes to agent sidecar
3. pi runtime starts turn and streams events
4. UI renders text deltas
5. On tool call:
 5.1 pi requests tool execution via host bridge
  5.2 Node Local Host resolves the durable session mode and evaluates the authoritative
      Plan/Goal/Agent tool policy before permission modes
  5.3 UI confirms if required, including a separate Plan/Goal approval request and
      the selected shell identity for Bash
 5.4 Node Local Host resolves the durable session's project and executes the tool in that
     workspace sandbox (never whichever sidebar tab is currently active)
 5.5 result returns to pi runtime
6. turn ends; session persistence updates
```

When the same Agent calls `SubmitPlan`, Node Local Host preserves the exact Markdown
bytes in a new immutable `<workspaceRoot>/.pi/plan/*.md` artifact, records its
relative path/hash/size and structured title/question in `plan_approvals`, and
waits for `plans.resolve`. The approval card opens that artifact. Approval
atomically changes the durable session to Agent with the selected permission
mode and queues a fresh execution turn. Reject, expiry, host/sidecar crash, and
persistence failure grant no execution capability. A startup transaction
interrupts pending approvals and queued/running execution fields before RPC
service, with no replay; an already-approved interrupted execution leaves the
session in Agent.

The renderer may display Plan state and approval UI, but it is only a projection
of live host/runtime events for the current renderer lifetime. It retains the
latest proposal/execution snapshot per session in renderer memory; a renderer
reload rehydrates only a still-pending row through `plans.pending`, not a
terminal approval or execution card. It cannot authorize a tool or choose a mode
for host policy by sending a conflicting request field.

The renderer may retain several project tabs, but this does not create several
host workspace singletons. One project supplies visible shell context;
session-bound project identity supplies each turn's privileged tool root.

## 5. Why Node Local Host + pi

| Approach | Verdict |
|---|---|
| Pure TS Electron main for everything | simpler, weaker systems boundary |
| Full Node Local Host rewrite of agent loop | duplicates pi behavior and loses pi leverage |
| **Node Local Host + pi sidecar** | chosen: one local persistence and capability owner plus the mature agent engine |

Rust and Python Hosts are retired from the desktop runtime. ADR 0351 makes Node
Local Host the only implementation in a dedicated Electron `utilityProcess`.

## 6. Process model

Transport: authenticated local gRPC over a private Unix-domain socket.

MVP target processes:

1. Electron main (including the optional loopback MCP control server)
2. Electron renderer
3. Node Local Host
4. Node pi agent sidecar

Dev mode may colocate some services, but contracts stay the same.

## 7. Extension points

- Tool providers (builtin / plugin / user MCP)
- Local MCP control clients for reviewed desktop operations
- Session backends
- Model catalog sources
- Permission policy packs
- Locale packs
- Market providers (post-MVP)

## 8. Packaging implications

Desktop package must ship:

- Electron app
- one bundled Node Local Host utility process
- one bundled pi sidecar entry under `Resources/agent-runtime/sidecar.js`, run
  by the Electron binary with `ELECTRON_RUN_AS_NODE=1`
- Every shipped product locale catalog, plus only the Chromium locale packs
  needed for those product languages
- target-native runtime modules only when a retained capability cannot be
  bundled safely

Renderer-only libraries are build inputs. Vite must emit their executable
code and lazy assets under `out/renderer`; electron-builder must not also copy
their original production `node_modules` trees into ASAR. Electron Main may
inline pure-JS workspace helpers while native or runtime-resolved modules stay
external. Release packages exclude dependency source maps, tests, examples,
declarations, and non-target native prebuilds without replacing local assets
with network fetches.
