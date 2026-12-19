# 07. Node Local Host

> **翻译说明：** 本页是与 [英文源规格](/spec/02-architecture/07-node-local-host) 对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

- 状态：当前架构
- 决策：[ADR 0351](/adr/0351-retire-python-host)
- 历史引入决策：[ADR 0349](/adr/0349-node-local-host-utility-process)，其运行时选择条款已由 ADR 0351 取代

## 1. 所有权与进程边界

apps/node-host 中的 Node Local Host 是唯一随桌面交付的 Local Host。Electron Main 作为薄编排层，在 Electron utilityProcess 中监管 Host。Renderer 和 Agent Runtime 不直接打开 SQLite，也不执行特权 Host 文件操作。

Node Local Host 独占认证本地 gRPC、SQLite 持久化与 schema 升级、Host 能力、权限、插件宿主服务和本地文件系统操作。必须保留现有权限、路径包含校验、锁、事务、审计和失败保护行为。

## 2. 现有数据库兼容性

现有数据库继续保存在 python-host/host.sqlite。Node Local Host 原地打开该路径，并在该数据库上升级受支持的 schema。python-host 目录名仅为兼容现有用户数据而保留；它不表示需要或选择 Python 运行时。

退役 Host 时不得复制、重命名或删除数据库。schema 升级失败或遇到不支持的版本时，必须保留源数据库并报告错误。原生 Pi 会话 JSONL 仍由 Agent Runtime 持有，不会镜像到 Host SQLite。

## 3. 启动与安全

Electron Main 启动 Node Host utility 入口，传递 socket、数据库和协议位置，并通过 utilityProcess 私有消息通道发送 bootstrap token。不得把 token 放入进程参数或环境变量。Host 仅通过私有本地 socket 提供服务，并认证 HostControl RPC。

Host 校验私有状态路径、拒绝符号链接替换，并为 socket 和解析后的数据库使用非阻塞 advisory lock。更新相关状态的 SQLite 写入必须保持事务性。Main 负责进程监管和面向用户的启动状态，不实现 Host 存储逻辑。

## 4. 退役范围

当前桌面包、CI 和运维说明不包含 Node Local Host 运行时、启动器、fallback 或 parity 验收路径。Node Local Host 源码和迁移期间的 ADR 可以作为历史记录保留，但不属于受支持的运行选项。ADR 0349 记录早期分阶段迁移方案，其运行时选择已由 ADR 0351 取代。

## 5. 验证

Node Host 的构建、类型检查和单元/进程测试通过 @loom/node-host workspace package 执行。桌面打包 footprint 测试检查 Node Host 入口与协议资源，并拒绝已退役 Python Host 的打包路径。文档和策略检查命令为 pnpm docs:check 和 pnpm check:agent-policy。
