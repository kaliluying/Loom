<div align="center">

<img src="docs/public/readme/logo.png" alt="loom" width="104" />

# loom

### 本地优先的 AI Agent 桌面工作台

把项目、持久化会话、子 Agent、Codemode、插件和模型装进一个桌面应用——不用寄生在 IDE 里，也不用守着一个终端会话。

本地优先 · 模型自由 · 插件驱动 · macOS / Linux

<br />

[![License: LGPL v3](https://img.shields.io/badge/License-LGPLv3-blue.svg)](LICENSE)

[使用文档](docs/zh-CN/guide/index.md) ·
[插件开发](docs/plugin-development.md) ·
[架构说明](docs/zh-CN/spec/02-architecture/01-architecture.md) ·
[English](README.en.md)

<br />

<img src="docs/public/readme/home_zh.webp" alt="loom 工作台" width="94%" />

</div>

> **0.1.x — Early Preview。** 已能承担真实工作，插件接口和桌面能力仍在演进。

---

## loom 是什么

终端 Agent 擅长执行命令，IDE Agent 被困在单一编辑器里。**loom** 给 Agent 一个自己的桌面工作空间：一个项目、一个重启后还在的会话、一块 diff 与预览面板，以及在一个上下文窗口不够用时可以并行的子任务。

它是 [PI-Desktop](https://github.com/vastsa/PI-Desktop) 的下游 fork，构建在 [pi](https://github.com/badlogic/pi-mono) 之上，版本锁定在 `1.7.0`。

## 它真正不同的地方

**工作台本身就是产品。** `项目 → 会话 → Agent → 工作`。会话、流式检查点和草稿都存在 SQLite 里，中断的运行会接着走而不是消失。diff、命令输出、生成的卡片和实时 HTML 预览都在对话旁边打开。

**特权只跨一道边界。** 所有触碰文件、shell、网络或密钥的工具调用都经过 Python Host：路径锁、系统钥匙串凭证、审计记录，以及权限模式（`ask` / `accept-edits` / `auto`）。

**一个上下文窗口装不下所有事。** 在隔离的 QuickJS 沙箱里批量执行工具调用，或把任务委派给带 git worktree 隔离和备用模型链的子 Agent。

## 三种执行模式

| 模式 | 做什么 |
| --- | --- |
| **Agent** | 直接在项目里读、改、跑、测、迭代。 |
| **Plan** | 先探索并产出结构化方案，再按方案执行。 |
| **Goal** | 锁定目标和验收标准，然后推进到完成。 |

## 能力

- **Codemode** — `@earendil-works/pi-codemode` 在 QuickJS/WASI worker 里执行编排脚本：`tools.<name>(args)`、带类型的 `outputSchema`、`store()` / `load()`、`searchTools()`、`// @options:`、嵌套调用链路，同时不把中间输出灌进对话。
- **模型** — OpenAI、Anthropic、Google、GitHub Copilot、OpenAI 兼容网关、Ollama、LM Studio。按会话切换模型和推理档位，运行中也能换。
- **插件** — 命令、面板、工作面板视图、悬浮组件、主题、Agent 工具、技能和常驻后台服务；用 `@loom/plugin-devkit` 打包成 `.piplug`。
- **MCP** — 用户自行配置的 stdio 与 Streamable HTTP 服务器，支持 `outputSchema` 和 OAuth。
- **迁移** — 通过 `loom.agent-migration`（默认关闭）导入 Claude Code、Codex、OpenCode、Pi、Cursor、CC Switch 的会话、供应商配置、MCP 服务器和技能。

<table>
<tr>
<td width="50%">

<img src="docs/public/readme/chat_zh.webp" alt="loom 会话" />

<p align="center"><sub>带对话小地图和工作面板的会话</sub></p>

</td>
<td width="50%">

<img src="docs/public/readme/plugins_zh.webp" alt="loom 插件" />

<p align="center"><sub>插件同时扩展 Agent 和桌面界面</sub></p>

</td>
</tr>
</table>

## 隐私

| 数据 | 存在哪 |
| --- | --- |
| 项目、会话、设置、日志 | 本地 SQLite，由 Python Host 持有 |
| API Key、OAuth 凭证 | 系统钥匙串 |
| 遥测 | 无 |
| 模型请求 | 从你的机器直接发给你配置的供应商 |

不需要 loom 账号，也没有中转服务。

## 架构

```text
Renderer（React + Zustand）
   ↓ preload IPC
Electron Main（薄编排层，插件 / MCP 代理）
   ├──→ Python Host（SQLite、工具执行、权限、审计、worktree）
   └──→ Agent Runtime（pi-agent-core · pi-ai · pi-codemode · pi-coding-agent 1.7.0）
```

## 快速开始

依赖：**Node.js** `>= 22.19.0`、**pnpm** `>= 10`、**Python** `>= 3.10`、**uv**。

```bash
pnpm install
uv sync --locked --directory apps/python-host

pnpm build:js
pnpm --filter @loom/agent-runtime bundle

pnpm dev
```

检查：

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm docs:check
pnpm check:pi-dependencies
pnpm check:pi-patches
```

## 文档与贡献

- [使用文档](docs/zh-CN/guide/index.md) · [插件开发](docs/plugin-development.md)
- [架构说明](docs/zh-CN/spec/02-architecture/01-architecture.md) · [规格索引](docs/spec/README.md) · [ADR 索引](docs/adr/README.md)
- [E2E 测试计划](docs/spec/06-delivery/04-e2e-test-plan.md) · [发布手册](docs/spec/06-delivery/06-release-runbook.md) · [AGENTS.md](AGENTS.md)

欢迎 issue、pull request、插件、技能、MCP 集成和文档贡献。如果某个工作流可以做成插件，就用 `@loom/plugin-devkit` 实现，让 Core 保持专注。

[PI-Desktop](https://github.com/vastsa/PI-Desktop) 的下游 fork，由 [pi](https://github.com/badlogic/pi-mono) 驱动。

## 许可证

**loom** 采用 **GNU Lesser General Public License v3.0**。详见 [LICENSE](LICENSE)。
