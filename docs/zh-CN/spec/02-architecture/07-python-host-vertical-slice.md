# Python Host 能力迁移切片

> [英文源规格](/spec/02-architecture/07-python-host-vertical-slice)：Python Host capability migration slice

- 状态：macOS/Linux 桌面使用 Python Host 承载已迁移的本地能力。
- 范围：本地协议、权限、持久化、恢复、会话能力和项目组能力。
- 非目标：Windows 桌面支持，以及已经退役的远程 Host / 无头端产品链路。

## 当前边界

桌面启动 Python Host 和 Node Agent Runtime。Python Host 是迁移后本地
SQLite 数据的权威持有者；Electron Main 通过现有 Python Host Bridge 路由
本地能力，Renderer 继续只使用 IPC。旧 Rust 数据库和转录仅保留为只读
兼容迁移输入；当前运行时不存在 Rust Host，也没有远程或无头 Host 产品功能。

| RPC 组 | 方法 | 当前状态 |
| --- | --- | --- |
| Config Sync | `configSync.*` | Python Host 提供本地实现 |

## 验收

验证本地项目组、会话能力、权限读取、事件恢复、租约与重启隔离；不得调用
真实 Provider 或远程 Host。详细协议、错误和测试步骤以英文源规格为准。

```text
Local Desktop -> Electron Main -> Python Host -> SQLite
```
