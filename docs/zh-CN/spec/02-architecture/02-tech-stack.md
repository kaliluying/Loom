# 02. 技术栈

> **翻译说明：** 本页是与 [英文源规格](/spec/02-architecture/02-tech-stack) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。


## 1. 栈表

| 图层 | 科技 | 基线 | 注释 |
|---|---|---|---|
| 桌面外壳 | Electron | 最新稳定版（pin 位于 impl） | 应用程序外壳 |
| 用户界面 | React 19 + TypeScript | 现代马厩 | 英语优先的 UI |
| 捆绑器 | 电子vite / Vite | 稳定 | 多入口构建 |
| 造型 | Tailwind CSS 4 | 稳定 | 效用第一 |
| 状态 | 祖斯坦 | 稳定 | 用户界面状态 |
| 主机后端 | **Python**（默认）/ **Node**（可选启用） | Python 3.10+（`uv.lock`）；Node `utilityProcess`（`apps/node-host`，ADR 0349） | tools/plugins/permissions/persistence 适配器 |
| 主机 RPC | authenticated local gRPC | `packages/host-protocol` 中的 Protobuf 契约（`grpcio` / `@grpc/grpc-js`） | Electron 主 ↔ Local Host |
| Agent engine | `@earendil-works/pi-agent-core` | 1.9.0 | agent loop |
| Model API | `@earendil-works/pi-ai` | 1.9.0 | provider adapters, OAuth, and stream handling |
| Model catalog | models.dev + Pi Providers/Models | bundled models.dev + pinned Pi 1.9.0 | models.dev chat metadata; Pi account IDs, wire capabilities, and typed operations |

> models.dev owns published chat metadata; pi-ai owns transports and auth.
> Host 持有 Desktop 账户行、凭据和显式绑定覆盖。
> Agent Runtime 自行维护桌面上下文投影和检查点压缩。过渡期内，
> pi-coding-agent 仅用于原生 Pi 会话续接和可信扩展兼容 shim；它不负责
> Desktop Agent 循环、压缩或持久会话存储。详见
> [pi 运行时依赖边界](06-pi-runtime-dependency-boundary.md)。

| Node 运行时 | Node.js | `>= 22.19` | 圆周率要求 |
| 数据库 | SQLite | Python `sqlite3` / Node `node:sqlite`（v21） | sessions/settings |
| 包装 | 电子制造商 | 稳定 | macOS arm64、Intel x64 及 Linux x64、arm64 发布通道 |
| 包管理器 | PNPM | 12.26.0 | JS 单一仓库 |
| Lint/test | Biome + Vitest + Node tests + pytest | 锁定的工作区工具 | JavaScript 与 Python Host 质量 |
| 架构 (TS) | 打字机 | 冷冻（D011） | 共享合约 |
| 国际化 | i18next + 反应-i18next | 冷冻 (D012) | 英语源语言环境 |

## 2. 工程中的语言政策

- 产品字符串：英文源
- Specs/ADRs：英语初级
- 代码标识符：英文
- Commits/issues/PRs：英语优先

## 3. Host 实现

Python Host 是受支持 macOS/Linux 桌面版默认的本地特权 Host，负责 SQLite、
工作区能力、权限、插件和 Host RPC；ADR 0349 则提供可选启用的 Node.js
Local Host（`apps/node-host`，通过 `LOOM_HOST_LAUNCHER=node` 选择），运行在独立
Electron `utilityProcess` 中并通过 `node:sqlite` 与 `@grpc/grpc-js` 复用同一
gRPC v1 与 SQLite v21 契约。Rust Host 已由 ADR 0347 退役，ADR 0348 已停止其
数据导入。当前程序只打开 `python-host/host.sqlite`；数据根目录下的
`pi.sqlite` 和旧转录会被忽略并保持不变。已有 Python Host schema 会原地升级到 v21。

## 4. 为什么将 pi 保留在 Node/TS 中

- 成熟的多提供商支持
- 现有代理事件模型
- skills/extensions 生态系统杠杆
- 避免重写代理框架

## 5. 依赖边界

### 允许
- 官方 pi 包
- 主流Electron/React生态系统
- Python Host 用于文件系统、进程、SQLite 与 RPC 能力

### 小心
- 重型本机节点插件
- 多个竞争的 RPC 框架
- 大型编辑器堆栈太早（摩纳哥）

### 不在 MVP 中
- 远程网关框架
- 市场后端
- 自定义 LLM 提供商 SDK 替换 pi-ai

### 生产包装边界

- 仅渲染器库是 development/build 依赖项，因为 Vite
  将其运行时代码和惰性资产捆绑到 `out/renderer` 中。
- Electron Main 将纯 JavaScript 工作区包打入主进程构建产物。
- `Resources/agent-runtime/sidecar.js`是唯一独立的pi sidecar
  捆绑。完整的 `@pi-desktop/agent-runtime` 包树不能是
  复制到 ASAR 作为第二个运行时。
- 桌面包不再包含交互式 PTY 依赖；Agent Bash 仍是由 agent sidecar
  所有的非交互式运行时能力。
- 依赖源映射、测试、示例和声明是构建输入，
  不释放资产。许可证和通知文件仍然可分发。
- Mermaid、KaTeX 和 Shiki 等惰性渲染器功能仍保留在本地
资产;包大小优化不得引入运行时 CDN 获取。

## 6. 构建矩阵 (MVP)

- JS 工作区构建 (`pnpm`)
- Python Host 环境与测试（`uv sync`、`pytest`）
- 集成烟雾（`pnpm dev`启动所有层）
