<div align="center">

<img src="docs/image/readme/logo.png" alt="loom" width="104" />

# loom

### 本地优先、可拆卸的 AI Agent 桌面工作台

**把项目、持久化会话、多 Agent 编排、QuickJS Codemode、插件和模型装进一个桌面环境。**

本地优先 · 模型自由 · 插件驱动 · macOS / Linux

<br />

[![License: LGPL v3](https://img.shields.io/badge/License-LGPLv3-blue.svg)](LICENSE)

[使用文档](docs/zh-CN/guide/index.md) ·
[插件开发](docs/plugin-development.md) ·
[界面预览](docs/zh-CN/guide/screenshots.md) ·
[架构说明](docs/zh-CN/spec/02-architecture/01-architecture.md) ·
[English](README.md)

<br />

<img src="docs/image/readme/home_zh.webp" alt="loom 工作台" width="94%" />

<br />

**你的项目留在本地 · 你的模型随时可换 · 你的工作台由你组装**

</div>

> **当前发布线：`0.1.x`（Early Preview）。** 已可用于日常开发与 Agent 工作流，部分插件接口、规格与桌面能力仍在持续演进。

---

## 为什么是 loom？

终端 Agent 擅长命令行执行，IDE Agent 寄生在单一编辑器里。**loom** 为 AI Agent 提供一个独立、长期、可扩展的专属桌面工作空间：

<table>
<tr>
<td width="25%" valign="top">

### 独立工作台

不绑定某个 IDE 或 Terminal。

项目、会话、代码评审、实时预览、定时自动化与 Agent 都在同一桌面环境中协同工作。

</td>
<td width="25%" valign="top">

### Host 级安全边界

所有高权限工具调用均须经过 Python Host 网关。

SQLite 持久化、工作区路径锁、系统钥匙串凭据以及 `允许 / 询问 / 拒绝` 审批全部由本地 Host 掌控。

</td>
<td width="25%" valign="top">

### 多 Agent 与 Codemode

复杂任务不必挤在同一个 Context 里。

在 QuickJS 沙箱内单轮批量编排工具、通过 Git Worktree 隔离派发 Subagent，或并行调度多个 Worker Session。

</td>
<td width="25%" valign="top">

### 模型自由

云端模型、OAuth 账号、自建网关或本地推理服务。

不同会话甚至同一会话的不同阶段可随时切换模型与推理强度，工作流无需推倒重来。

</td>
</tr>
</table>

---

## 核心能力

### 持久化工作流（`Project → Session → Agent → Work`）
- 管理多个本地仓库与项目分组，支持会话置顶（Pin）、归档、分支（Fork）与全文检索。
- Agent 运行期间支持继续排队发送提示词（Queue Prompt）、使用 `@` 引用文件、通过 `/` 调用斜杠命令，并在右侧 Work Panel 查看 Diff、命令输出、生成式 UI 卡片或内置浏览器实时预览（BrowserPreview）。
- 流式检查点写入本地 SQLite（`apps/python-host`），应用重启后可恢复未完成现场与草稿。
- 支持导入 **Claude Code**、**Codex**、**OpenCode** 与 **Pi** 的本地历史会话，并支持原生 Pi 会话续接。

### 三种工作模式
| 模式 | 适用场景 | 权限与执行边界 |
| --- | --- | --- |
| **Agent** | 日常编码、读写文件、执行命令、跑测试与迭代修复 | 经过 Python Host 权限审批（`Allow / Ask / Deny`） |
| **Plan** | 先研读代码库并形成可审查的实施计划，不直接改动业务代码 | 受契约模式工具限制约束 |
| **Goal** | 锁定目标与验收标准，由 Agent 自主规划路径并持续推进 | 受 Host 模式边界与确认策略保护 |

### QuickJS WASI Codemode
基于 `@earendil-works/pi-codemode`，**loom** 允许 Agent 在隔离的 QuickJS WebAssembly worker 中运行多步 JavaScript 编排脚本（`codemode`）：
- 在单轮模型回复内通过 `tools.<name>(args)` 批量串联工作区工具、生图、分类器与插件 / MCP 工具，中间原始输出不挤占主对话上下文。
- 严格继承 `Agent` / `Plan` / `Goal` 模式隔离、Host 审批、路径锁与嵌套调用链追踪（`nestedParentToolCallId`）。
- 支持工具 `outputSchema` / `structuredContent` 原生对象返回、会话内 `store()` / `load()` 键值缓存、沙箱内渐进式发现 `searchTools()` / `describeTool()`、`// @options:`（`timeout_ms`、`max_output_tokens`）以及 `CODEMODE_SOURCE_GRAMMAR` 语法约束采样。

### Subagents 与 Session Orchestrator
- **Subagents：** 将调研、实现、测试分析或代码审查派发到独立子上下文，支持 **Git Worktree 隔离** 与按优先级排序的 **备用模型回退链（Fallback Models）**。
- **Session Orchestrator：** 由主会话并行编排多个完整 Worker Session——每个 Worker 都拥有独立上下文、完整对话记录与可审查的执行现场。

<table>
<tr>
<td width="50%">

<img src="docs/image/readme/session-orchestrator-overview.png" alt="Session Orchestrator" />

<p align="center"><sub>在父会话中并行编排多个 Worker Session</sub></p>

</td>
<td width="50%">

<img src="docs/image/readme/session-orchestrator-worker.png" alt="Worker Session" />

<p align="center"><sub>每个 Worker 都是完整、可直接点开查看的 loom 会话</sub></p>

</td>
</tr>
</table>

### 模型自由与本地优先隐私
支持 **OpenAI · Anthropic · Google · Amazon Bedrock · GitHub Copilot · OpenAI Compatible API · 自建 Gateway · Ollama · LM Studio · 本地模型**。

| 数据类别 | 默认处理方式 |
| --- | --- |
| 项目、会话、设置与日志 | 全部保存在本地（SQLite 由 Python Host 独占管理） |
| API Key 与 OAuth 凭据 | 保存在操作系统钥匙串（OS Keychain） |
| loom 遥测上报 | 无 |
| 模型请求 | 由本机直接发送至你配置的 Provider |

**无需 loom 账号，也无需经过 loom 云端中继。**

### 插件、Skills 与 MCP 生态
**loom** 将可扩展能力作为桌面工作台的一等公民：
- **扩展桌面界面：** 全局命令（Commands）、独立插件面板（Panels）、右侧工作区视图（Work Panel Views）、悬浮微件（Floating Widgets）与主题（Themes）。
- **扩展 Agent 能力：** Agent Tools、可复用 Skills、模型补全接口（Completion）以及受信任的 Pi Extensions。
- **扩展运行平台：** 插件内置及用户自配 **MCP Servers**（支持 stdio 与 Streamable HTTP，透传 `outputSchema` 与 OAuth）、常驻后台服务（Services）以及插件间消息总线（Message Bus）。
- 可通过 `@pi-desktop/plugin-devkit`（`pi-plugin`）打包 `.piplug` 分发或从插件市场安装。

---

## 界面预览

<table>
<tr>
<td width="50%">

<img src="docs/image/readme/chat_zh.png" alt="loom 会话界面" />

<p align="center"><sub>带滚动条缩略导航与右侧工作区的持久化会话</sub></p>

</td>
<td width="50%">

<img src="docs/image/readme/model_zh.png" alt="loom 模型选择" />

<p align="center"><sub>在会话内随时切换模型与推理等级</sub></p>

</td>
</tr>
<tr>
<td width="50%">

<img src="docs/image/readme/plugins_zh.png" alt="loom 插件市场" />

<p align="center"><sub>既扩展 Agent 工具也扩展桌面界面的插件体系</sub></p>

</td>
<td width="50%">

<img src="docs/image/readme/addmodel_zh.png" alt="loom 模型接入" />

<p align="center"><sub>接入云端厂商、兼容接口、自定义网关或本地模型</sub></p>

</td>
</tr>
</table>

<div align="center">

**[查看更多界面截图 →](docs/zh-CN/guide/screenshots.md)**

</div>

---

## 架构与 Pi 底座

**loom** 通过严格的进程边界拆分交互界面、桌面编排、宿主机持久化与 Agent 执行：

```text
Renderer (React + Zustand UI)
   ↓ Preload IPC
Electron Main (轻量编排与插件 / MCP 代理)
   ├──→ Python Host (SQLite 持久化、工具执行、权限审批、审计、Worktree)
   └──→ Node Agent Runtime (pi-agent-core · pi-ai · pi-codemode · pi-coding-agent 1.7.0)
```

- **Agent 引擎：** 基于锁定在 **`1.7.0`** 的 [pi](https://github.com/badlogic/pi-mono) 生态（`@earendil-works/pi-agent-core`、`pi-ai`、`pi-codemode`、`pi-coding-agent`、`pi-mcp`）。
- **宿主机权威层：** `apps/python-host` 独占 SQLite 数据库、文件读写修改、命令执行、凭据注入与审计记录。

---

## 快速开始

### 安装包格式

| 平台 | 架构 | 包格式 |
| --- | --- | --- |
| macOS | Apple Silicon / Intel | `.dmg` / `.zip` |
| Linux | x64 / ARM64 | `.AppImage` / `.deb` / `.rpm` / `.asar` |

> macOS 发布工作流支持 Developer ID 签名与 Apple 公证。Linux 软件包需要 **glibc 2.35+**（如 Ubuntu 22.04+、Debian 12+、Fedora 36+，可通过 `ldd --version` 检查）。

### 从源码运行

#### 环境要求
- **Node.js** `>= 22.19.0`
- **pnpm** `>= 10`
- **Python** `>= 3.10`
- **uv**

#### 安装与启动

```bash
pnpm install
uv sync --locked --directory apps/python-host

pnpm build:js
pnpm --filter @pi-desktop/agent-runtime bundle

pnpm dev
```

#### 常用校验命令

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

## 文档与参与贡献

- [使用指南](docs/zh-CN/guide/index.md) · [插件开发指南](docs/plugin-development.md) · [界面预览](docs/zh-CN/guide/screenshots.md)
- [架构总览](docs/zh-CN/spec/02-architecture/01-architecture.md) · [规格文档索引](docs/zh-CN/spec/README.md) · [ADR 索引](docs/adr/README.md)
- [端到端测试计划](docs/zh-CN/spec/06-delivery/04-e2e-test-plan.md) · [发布手册](docs/spec/06-delivery/06-release-runbook.md) · [AGENTS.md](AGENTS.md)

欢迎提交 Issue、Pull Request、插件、Skill、MCP 集成或文档改进。对于独立的工作流能力，优先考虑通过 `@pi-desktop/plugin-devkit` 开发为插件，让核心保持精简。

基于 [上游 PI-Desktop](https://github.com/vastsa/PI-Desktop) 演进，由 [pi](https://github.com/badlogic/pi-mono) 驱动。

---

## 开源协议

**loom** 基于 **GNU Lesser General Public License v3.0** 开源，详见 [LICENSE](LICENSE)。
