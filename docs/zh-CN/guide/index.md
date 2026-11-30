---
title: 快速开始
description: PI-Desktop 产品和文档结构的中文导览。
---

# 快速开始

PI-Desktop 是一个本地优先的 AI 编程代理桌面客户端。它让工作区、宿主进程、代理运行时和模型配置保持可见、可检查，同时让日常编码保持直接。

## 从哪里开始

| 你想了解… | 从这里开始 |
|---|---|
| 应用界面长什么样 | [界面截图](screenshots.md) |
| 如何运行周期任务 | [定时任务](automations.md) |
| 如何添加 MCP 目录并填写密钥 | [MCP 市场](mcp-market.md) |
| 当前交付了什么 | [产品范围](../spec/01-product/01-product-scope.md) |
| 系统如何协作 | [系统架构](../spec/02-architecture/01-architecture.md) |
| 协议和存储边界 | [运行时规格](../spec/03-runtime/README.md) |
| 如何开发插件 | [插件开发](../plugin-development.md) |
| 为什么做出某个决策 | [ADR 索引](../adr/index.md) |
| 如何验证行为变化 | [E2E 测试计划](../spec/06-delivery/04-e2e-test-plan.md) |

这张表与英文快速开始页保持相同顺序；如果你需要完整英文技术正文，
可以直接打开 [English guide](../../guide/index.md)。

## 系统心智模型

```text
Renderer UI  →  Electron orchestration  →  Python Host
      ↓                    ↓                       ↓
  transcript          pi Node sidecar          SQLite + local capabilities
```

Renderer 负责呈现；Electron main 协调窗口生命周期、IPC 路由、进程监管、
插件、MCP 桥接和可选的回环 MCP 控制服务；Python Host 负责工具执行与
工作区沙箱、权限网关、插件宿主服务、RPC 与持久化；pi sidecar 负责代理循环和模型工作。

## 文档语言说明

在仓库根目录运行 `pnpm docs:dev` 可以打开本地文档站。中文入口提供与英文一致的产品导览、主题地图和完整规格正文。每个中文规格页都
保留英文源页面链接；代码、协议字段和标识符不翻译。英文仍是最终源事实，但你
不需要为了阅读完整内容不断跳回英文站点。

打开[英文快速开始](../../guide/index.md)，或使用站点搜索查找协议方法、错误码和决策编号。
