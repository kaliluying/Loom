<div align="center">

<img src="docs/public/readme/logo.png" alt="loom" width="104" />

# loom

### A local-first desktop workspace for AI agents

Projects, persistent sessions, subagents, codemode, plugins, and models in one app — no IDE plugin, no terminal session to babysit.

Local-first · Model-agnostic · Plugin-powered · macOS / Linux

<br />

[![License: LGPL v3](https://img.shields.io/badge/License-LGPLv3-blue.svg)](LICENSE)

[Documentation](docs/guide/index.md) ·
[Plugin Development](docs/plugin-development.md) ·
[Architecture](docs/spec/02-architecture/01-architecture.md) ·
[简体中文](README.md)

<br />

<img src="docs/public/readme/home.webp" alt="loom workspace" width="94%" />

</div>

> **0.1.x — Early Preview.** Good enough to drive real work; plugin APIs and desktop surfaces are still moving.

---

## What loom is

Terminal agents are good at commands. IDE agents are stuck inside one editor. **loom** gives an agent its own desktop workspace: a project, a session that survives restarts, a diff and preview panel, and parallel child runs when one context window is not enough.

It is a downstream fork of [PI-Desktop](https://github.com/vastsa/PI-Desktop), built on the [pi](https://github.com/badlogic/pi-mono) agent stack pinned at `1.7.0`.

## What it does differently

**The workspace is the product.** `Project → Session → Agent → Work`. Sessions, streaming checkpoints, and drafts live in SQLite, so an interrupted run resumes instead of vanishing. Diffs, command output, generated cards, and live HTML previews open beside the transcript.

**Privileges cross one boundary.** Every tool call that touches files, shell, network, or secrets goes through the Python host: path locks, OS keychain credentials, an audit trail, and permission modes (`ask` / `accept-edits` / `auto`).

**One context window is not enough.** Batch tool calls inside an isolated QuickJS sandbox, or delegate to subagents with git worktree isolation and fallback model chains.

## Execution modes

| Mode | What it is |
| --- | --- |
| **Agent** | Read, edit, run, test, iterate directly in the project. |
| **Plan** | Explore first, produce a structured plan, then execute against it. |
| **Goal** | Lock objectives and acceptance criteria, then drive to completion. |

## Capabilities

- **Codemode** — `@earendil-works/pi-codemode` runs orchestration scripts in a QuickJS/WASI worker: `tools.<name>(args)`, typed `outputSchema`, `store()` / `load()`, `searchTools()`, `// @options:`, and nested-call lineage — without flooding the transcript with intermediate output.
- **Models** — OpenAI, Anthropic, Google, GitHub Copilot, OpenAI-compatible gateways, Ollama, LM Studio. Swap model and reasoning level per session or mid-run.
- **Plugins** — commands, panels, work-panel views, widgets, themes, agent tools, skills, and background services; package them as `.piplug` with `@loom/plugin-devkit`.
- **MCP** — user-configured servers over stdio and Streamable HTTP, with `outputSchema` and OAuth.
- **Migration** — import sessions, providers, MCP servers, and skills from Claude Code, Codex, OpenCode, Pi, Cursor, or CC Switch via `loom.agent-migration` (disabled by default).

<table>
<tr>
<td width="50%">

<img src="docs/public/readme/chat_en.webp" alt="loom session" />

<p align="center"><sub>Sessions with transcript minimap and Work Panel</sub></p>

</td>
<td width="50%">

<img src="docs/public/readme/plugins_en.webp" alt="loom plugins" />

<p align="center"><sub>Plugins that extend both the agent and the desktop</sub></p>

</td>
</tr>
</table>

## Privacy

| Data | Where it lives |
| --- | --- |
| Projects, sessions, settings, logs | Local SQLite, owned by the Python host |
| API keys, OAuth credentials | OS keychain |
| Telemetry | None |
| Model requests | Straight from your machine to your provider |

No loom account, no relay.

## Architecture

```text
Renderer (React + Zustand)
   ↓ preload IPC
Electron Main (thin orchestrator, plugin / MCP broker)
   ├──→ Python Host (SQLite, tool execution, permissions, audit, worktrees)
   └──→ Agent Runtime (pi-agent-core · pi-ai · pi-codemode · pi-coding-agent 1.7.0)
```

## Getting Started

Requirements: **Node.js** `>= 22.19.0`, **pnpm** `>= 10`, **Python** `>= 3.10`, **uv**.

```bash
pnpm install
uv sync --locked --directory apps/python-host

pnpm build:js
pnpm --filter @loom/agent-runtime bundle

pnpm dev
```

Checks:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm docs:check
pnpm check:pi-dependencies
pnpm check:pi-patches
```

## Documentation & Contributing

- [User Guide](docs/guide/index.md) · [Plugin Development](docs/plugin-development.md)
- [Architecture](docs/spec/02-architecture/01-architecture.md) · [Spec Index](docs/spec/README.md) · [ADR Index](docs/adr/README.md)
- [E2E Test Plan](docs/spec/06-delivery/04-e2e-test-plan.md) · [Release Runbook](docs/spec/06-delivery/06-release-runbook.md) · [AGENTS.md](AGENTS.md)

Issues, pull requests, plugins, skills, MCP integrations, and documentation are welcome. If a workflow can live as a Plugin, build it with `@loom/plugin-devkit` and keep the Core focused.

Downstream fork of [PI-Desktop](https://github.com/vastsa/PI-Desktop), powered by [pi](https://github.com/badlogic/pi-mono).

## License

**loom** is licensed under the **GNU Lesser General Public License v3.0**. See [LICENSE](LICENSE).
