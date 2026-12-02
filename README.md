<div align="center">

<img src="docs/public/readme/logo.png" alt="loom" width="104" />

# loom

### A local-first, modular desktop workspace for AI agents

**Bring projects, persistent sessions, multi-agent orchestration, QuickJS codemode, plugins, and models into one desktop environment.**

Local-first · Model-agnostic · Plugin-powered · macOS / Linux

<br />

[![License: LGPL v3](https://img.shields.io/badge/License-LGPLv3-blue.svg)](LICENSE)

[Documentation](docs/guide/index.md) ·
[Plugin Guide](docs/plugin-development.md) ·
[Architecture](docs/spec/02-architecture/01-architecture.md) ·
[简体中文](README.zh-CN.md)

<br />

<img src="docs/public/readme/home.webp" alt="loom workspace" width="94%" />

<br />

**Your projects stay local · Your models stay replaceable · Your workspace stays yours**

</div>

> **Current release line: `0.1.x` (Early Preview).** Usable for daily agent workflows while plugin APIs, specs, and desktop surfaces continue to evolve.

---

## Why loom?

Terminal agents excel at command execution, and IDE agents live inside a single editor. **loom** gives AI agents an independent, persistent, extensible desktop workspace of their own:

<table>
<tr>
<td width="25%" valign="top">

### Independent Workspace

No tie-in to a specific IDE or terminal.

Projects, sessions, diffs, previews, automations, and agents live together in one dedicated desktop app.

</td>
<td width="25%" valign="top">

### Host-Governed Safety

Every privileged tool call crosses the Python Host boundary.

SQLite persistence, workspace locks, OS keychain secrets, and `Allow / Ask / Deny` approvals stay under local host control.

</td>
<td width="25%" valign="top">

### Multi-Agent & Codemode

One context window does not fit every job.

Batch tool calls inside an isolated QuickJS sandbox, delegate to Subagents with git worktree isolation, or coordinate parallel Worker Sessions.

</td>
<td width="25%" valign="top">

### Model Freedom

Cloud APIs, OAuth providers, custom gateways, or local models.

Swap models and reasoning levels per session—or across steps—without rebuilding your workflow.

</td>
</tr>
</table>

---

## Key Capabilities

### Persistent Workspaces (`Project → Session → Agent → Work`)
- Manage multiple local repositories and project groups with pinned, archived, branched, and searchable sessions.
- Queue follow-up prompts while an agent is already streaming, reference files with `@`, invoke slash commands (`/`), and inspect diffs, command output, generated UI cards, or live HTML previews in the right-side Work Panel.
- Persist streaming checkpoints in SQLite (`apps/python-host`) so interrupted runs and drafts survive restarts cleanly.
- Import existing local sessions, provider configurations, MCP servers, and skills from **Claude Code**, **Codex**, **OpenCode**, **Pi**, **Cursor**, and **CC Switch** on demand via the built-in (disabled by default) `loom.agent-migration` extension (`apps/desktop/resources/plugins/loom.agent-migration`), or run native Pi sessions side by side.

### Three Execution Modes
| Mode | Purpose | Permission Model |
| --- | --- | --- |
| **Agent** | Read files, edit code, run commands, test, and iterate directly | Governed by Python Host approval rules (`Allow / Ask / Deny`) |
| **Plan** | Explore the codebase and produce a structured implementation plan first | Contract-mode tool restriction before any edits |
| **Goal** | Lock objectives and acceptance criteria, then drive execution toward completion | Host-enforced mode boundaries and tool confirmation policy |

### QuickJS WASI Codemode
Built on `@earendil-works/pi-codemode`, **loom** lets agents execute multi-step JavaScript orchestration scripts inside an isolated QuickJS WebAssembly worker (`codemode`):
- Call workspace, image-generation, classifier, plugin, and MCP tools via `tools.<name>(args)` in a single model turn without polluting the conversation context with raw intermediate outputs.
- Preserve mode isolation (`Agent` / `Plan` / `Goal`), host permission checks, path locking, and nested call lineage (`nestedParentToolCallId`).
- Support typed `outputSchema` / `structuredContent` return values, session-scoped `store()` / `load()`, progressive `searchTools()` / `describeTool()`, `// @options:` (`timeout_ms`, `max_output_tokens`), and `CODEMODE_SOURCE_GRAMMAR`.

### Subagents & Session Orchestrator
- **Subagents:** Delegate focused exploration, implementation, testing, research, or review tasks into isolated child contexts with optional **Git worktree isolation** and ordered **fallback model chains**.
- **Session Orchestrator:** Coordinate long-lived parallel Worker Sessions from a parent session—each Worker keeps its own full transcript, context, project scope, and inspectable history.

<table>
<tr>
<td width="50%">

<img src="docs/public/readme/delegation_dark_en.webp" alt="Subagent Delegation (Dark)" />

<p align="center"><sub>Parallel Subagent delegation inside a parent session</sub></p>

</td>
<td width="50%">

<img src="docs/public/readme/delegation_light_en.webp" alt="Subagent Delegation (Light)" />

<p align="center"><sub>Isolated child runs report status and diffs back cleanly</sub></p>

</td>
</tr>
</table>

### Model Freedom & Local-First Privacy
Use **OpenAI · Anthropic · Google · Amazon Bedrock · GitHub Copilot · OpenAI-Compatible APIs · Custom Gateways · Ollama · LM Studio · Local Models**.

| Data | Default Behavior |
| --- | --- |
| Projects, sessions, settings & logs | Stored locally (SQLite owned by Python Host) |
| API keys & OAuth credentials | Stored in OS Keychain |
| loom telemetry | None |
| Model requests | Sent directly from your machine to your configured provider |

No mandatory loom account and no mandatory cloud relay.

### Plugins, Skills & MCP
**loom** treats extensibility as a core desktop capability rather than just extra tool schemas:
- **Workspace UI:** Commands, standalone Panels, Work Panel Views, Floating Widgets, and Themes.
- **Agent Extensions:** Agent Tools, reusable Skills (`Skill`), Model Completion (`completion`), and trusted Pi Extensions.
- **Platform:** Plugin and user-configured **MCP Servers** (stdio & Streamable HTTP with `outputSchema` / OAuth), Resident Background Services, and inter-plugin Message Bus.
- Package and share extensions as `.piplug` archives with `@pi-desktop/plugin-devkit` (`pi-plugin`) or install them from the Marketplace.

---

## Screenshots

<table>
<tr>
<td width="50%">

<img src="docs/public/readme/chat_en.webp" alt="loom Session" />

<p align="center"><sub>Persistent sessions with transcript minimap and Work Panel</sub></p>

</td>
<td width="50%">

<img src="docs/public/readme/model_en.webp" alt="loom Model Selection" />

<p align="center"><sub>Switch models and reasoning effort inside any session</sub></p>

</td>
</tr>
<tr>
<td width="50%">

<img src="docs/public/readme/plugins_en.webp" alt="loom Plugins" />

<p align="center"><sub>Plugins and Marketplace extending both the agent and desktop UI</sub></p>

</td>
<td width="50%">

<img src="docs/public/readme/addmodel_en.webp" alt="loom Providers" />

<p align="center"><sub>Connect cloud providers, custom gateways, or local servers</sub></p>

</td>
</tr>
</table>

---

## Architecture & Pi Foundation

**loom** separates UI presentation, Electron orchestration, privileged host persistence, and agent execution across strict process boundaries:

```text
Renderer (React + Zustand UI)
   ↓ Preload IPC
Electron Main (Thin Orchestrator & Plugin/MCP Broker)
   ├──→ Python Host (SQLite, Tool Execution, Permissions, Audit, Worktrees)
   └──→ Node Agent Runtime (pi-agent-core · pi-ai · pi-codemode · pi-coding-agent 1.7.0)
```

- **Agent Engine:** Built on the [pi](https://github.com/badlogic/pi-mono) ecosystem pinned at **`1.7.0`** (`@earendil-works/pi-agent-core`, `pi-ai`, `pi-codemode`, `pi-coding-agent`, `pi-mcp`).
- **Privileged Host:** `apps/python-host` owns SQLite state, filesystem mutations, command execution, credential resolution, and read/write audit trails.

---

## Getting Started

### Packages

| Platform | Architecture | Format |
| --- | --- | --- |
| macOS | Apple Silicon / Intel | `.dmg` / `.zip` |
| Linux | x64 / ARM64 | `.AppImage` / `.deb` / `.rpm` / `.asar` |

> macOS release builds support Developer ID signing and Apple notarization. Linux packages require **glibc 2.35+** (Ubuntu 22.04+, Debian 12+, Fedora 36+; check with `ldd --version`).

### Run from Source

#### Requirements
- **Node.js** `>= 22.19.0`
- **pnpm** `>= 10`
- **Python** `>= 3.10`
- **uv**

#### Setup & Start

```bash
pnpm install
uv sync --locked --directory apps/python-host

pnpm build:js
pnpm --filter @pi-desktop/agent-runtime bundle

pnpm dev
```

#### Common Checks

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm docs:check
pnpm check:pi-dependencies
pnpm check:pi-patches
pnpm check:release-docs
```

---

## Documentation & Contributing

- [User Guide](docs/guide/index.md) · [Plugin Development](docs/plugin-development.md)
- [Architecture Overview](docs/spec/02-architecture/01-architecture.md) · [Specification Index](docs/spec/README.md) · [ADR Index](docs/adr/README.md)
- [E2E Test Plan](docs/spec/06-delivery/04-e2e-test-plan.md) · [Release Runbook](docs/spec/06-delivery/06-release-runbook.md) · [AGENTS.md](AGENTS.md)

Contributions (issues, pull requests, plugins, skills, MCP integrations, and documentation) are welcome. For self-contained workflows, consider building a Plugin with `@pi-desktop/plugin-devkit` first to keep Core focused.

Based on [upstream PI-Desktop](https://github.com/vastsa/PI-Desktop) and powered by [pi](https://github.com/badlogic/pi-mono).

---

## License

**loom** is licensed under the **GNU Lesser General Public License v3.0**. See [LICENSE](LICENSE) for details.
