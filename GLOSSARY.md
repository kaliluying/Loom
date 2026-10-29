# Agent Host Architecture

This glossary defines the terms used for the local Agent Host and its extension boundaries.
It describes domain language only; transport and implementation details belong in the architecture records.

## Host Boundaries

**Host**:
The privileged local service that owns system capabilities, durable Agent state, permissions, and persistence.
_Avoid_: Backend, server, daemon

**Internal Control Plane**:
The trusted control boundary through which the desktop orchestrator invokes Host capabilities and receives Host events.
_Avoid_: API layer, transport layer

**Extension Plane**:
The boundary through which plugins, MCP servers, and external tools contribute capabilities under Host-controlled permissions.
_Avoid_: Host API, plugin backend

**Trusted Host Client**:
An application component authorized to call the Internal Control Plane directly; Electron Main is the desktop's trusted client.
_Avoid_: Frontend client, Agent client

**Local Host**:
The Host instance running on the same machine as the desktop application and serving only local desktop clients.
_Avoid_: Local server, embedded backend

## Agent Execution

**Session**:
A durable conversation and project-bound Agent context that can contain many Turns over time.
_Avoid_: Chat window, run

**Turn**:
One root Agent orchestration run within a Session, triggered by a user request, scheduled request, or continuation.
_Avoid_: Message, request, Task

**Task**:
A bounded delegated Agent execution owned by a Turn; a Task may run asynchronously and may contain its own ToolCalls.
_Avoid_: Turn, job, background process

**ToolCall**:
One concrete invocation of one tool by a Turn or Task, with its own admission, execution, cancellation, and terminal outcome.
_Avoid_: Tool, operation, command

**Unknown Outcome**:
The terminal-uncertain state of a side-effecting ToolCall whose result cannot be established after a Host or transport failure.
_Avoid_: Failed, canceled

**Event Revision**:
The monotonic position used to reconcile Host state snapshots and subsequent events after a client disconnects or reloads.
_Avoid_: Timestamp, message index

**Capability Grant**:
A revocable permission bound to one Session, one project scope, and a named capability or capability class.
_Avoid_: Global allowlist, permanent approval

**Agent Runtime**:
The trusted execution component that runs the Agent Loop, calls model providers, assembles context, and translates model events into Host requests.
_Avoid_: Host, model gateway, UI runtime

**Agent Loop**:
The orchestration cycle that turns model input and ToolCall results into the next model request or a terminal Turn outcome.
_Avoid_: Turn, Host loop

**Capability**:
A Host-controlled action or resource that can be requested by an Agent Runtime, plugin, or MCP integration.
_Avoid_: Tool name, permission flag

**Capability Class**:
A policy grouping that gives related Capability requests a shared authorization boundary, such as `workspace.read`.
_Avoid_: Global permission, tool category

**Principal**:
The authenticated identity of a Host caller or extension, such as Electron Main, Agent Runtime, a built-in module, a plugin, or an MCP Server.
_Avoid_: Session ID, process name

**Audit Event**:
A structured record of a security-sensitive decision or side effect that is safe to retain without copying secrets or unbounded sensitive payloads.
_Avoid_: Debug log, transcript entry

**Third-Party Plugin**:
A plugin or MCP integration whose code is not part of the trusted desktop or Host release and therefore runs behind an explicit process and permission boundary.
_Avoid_: Built-in module, extension code

**Execution Lease**:
A time-bounded Host authorization for one Agent Runtime to advance a specific Turn or Task.
_Avoid_: Lock, session ownership

**Artifact**:
A Host-managed durable output referenced by identity, size, hash, and bounded metadata instead of being copied wholesale through the control protocol.
_Avoid_: Tool result string, attachment

**Turn Result Proposal**:
The Agent Runtime's proposed terminal outcome that the Host validates and commits as the authoritative Turn result.
_Avoid_: Final answer, database write

**Runtime Generation**:
A unique identity for one launched Agent Runtime instance, used to prevent a stale process from continuing a prior Turn after restart.
_Avoid_: Process ID, Session ID

**Event Subscription**:
A bounded client-specific stream of Host state changes that can be rebuilt from an Event Revision and Snapshot after disconnect.
_Avoid_: Log tail, message queue

