# Python Host 能力迁移切片

> [英文源规格](/spec/02-architecture/07-python-host-vertical-slice)：Python Host capability migration slice

- 状态：macOS/Linux 桌面默认使用 Python Host 承载已迁移的本地能力，同时依据 ADR 0349 提供可选 Node Host（`LOOM_HOST_LAUNCHER=node`）共享同一契约。
- 范围：本地协议、权限、持久化、恢复、会话能力和项目组能力。
- 非目标：Windows 桌面支持，以及已经退役的远程 Host / 无头端产品链路。

## 当前边界

桌面默认启动 Python Host（或按 ADR 0349 可选启用独立 `utilityProcess` 中的 Node
Local Host）和 Node Agent Runtime。当前激活的 Local Host 是本地 SQLite 数据的
权威持有者，并且只打开 `python-host/host.sqlite`。受支持的 schema 可原地升级到当前 v21（v20 新增可空的 `providers.owner_plugin_id` 及其部分索引，让插件声明的 provider 成为插件拥有的行（ADR 0259）；v19 新增并回填了 `turn_messages.search_text`）。
SQLite schema 的版本独立于本地 gRPC 协商版本（v1）和共享应用协议版本（v11）。
数据根目录下的旧 Rust `pi.sqlite`、旧转录和密钥文件会被忽略并
保持不变。Electron Main 通过现有 Python Host Bridge 路由本地能力，Renderer
继续只使用 IPC。当前运行时不存在 Rust Host、Rust 数据导入或本地回退路径，
也没有远程或无头 Host 产品功能。

## 验收

验证本地项目组、会话能力、权限读取、事件恢复、租约与重启隔离；不得调用
真实 Provider 或远程 Host。修订激活会保留目标用户消息之前的规范历史；重写按调用方顺序保存，并仅在压缩前缀变化时使摘要失效。带有持久化取消请求的父 Turn 提交取消结果时，会原子地结束已接受父取消请求的子 Task；仍处于运行态的 Task 会阻止父 Turn 结算。过期租约也会阻止兼容结算，Host 将其持久化为中断状态。指定的 `turn_id` 只确认 FIFO 队首；若指定后续 Turn，Host 会以 `TURN_NOT_NEXT` 拒绝，而不会跳过队列。详细协议、错误和测试步骤以英文源规格为准。
兼容 session.beginTurn 桌面调用同样由 Host Bridge 在活动 Turn 期间续租，结束时停止续租并等待正在进行的轮换；调用方仍只收到原有的 { turnId } 响应。

```text
Local Desktop -> Electron Main -> Python Host -> SQLite
```
