# ADR: Codemode sandbox execution boundary

- Status: Accepted for implementation
- Date: 2026-11-30
- Amends: spec 02-architecture/06-pi-runtime-dependency-boundary.md §2

## Context

Desktop agents frequently need to batch independent read-only inspections,
chain dependent tool lookups, or filter large tool outputs before presenting a
concise summary to the model. Making one provider round-trip per tool call adds
latency, inflates context tokens with raw intermediate results, and multiplies
transcript noise.

`@earendil-works/pi-codemode` provides an isolated QuickJS WebAssembly runtime
executed inside a dedicated Node `worker_threads` worker (`CodemodeSandbox`)
where scripts only access explicitly injected functions and bounded helpers
(`text()`, `image()`, `console.*`, `exit()`, `store()`, `load()`,
`searchTools()`, `describeTool()`, `ALL_TOOLS`). Adopting it safely in Loom
requires honoring the frozen process ownership, permission, cancellation,
mode-isolation, and bundle boundaries
established in `docs/project/pi-coding-agent-design-review.md`.

## Decision

1. **Narrow sandbox adapter in `@pi-desktop/agent-runtime`:** Loom integrates
   `@earendil-works/pi-codemode` directly behind a thin adapter
   (`packages/agent-runtime/src/codemode-tool.ts`) rather than running
   `pi-coding-agent`'s extension runtime or exposing raw host handles.
2. **Enabled by default across `agent`, `plan`, and `goal` modes:**
   - The `codemode` tool is always registered without an extra settings toggle.
   - Mode boundaries remain strictly enforced: in `agent` mode scripts may call
     mode-eligible session tools (`Read`, `Glob`, `Grep`, `Write`, `Edit`,
     `Bash`, `BrowserPreview`, `asktool`, `TodoWrite`, `Skill`, plugin/MCP
     tools, etc.); in `plan` and `goal` modes scripts receive only the
     contract-mode-eligible tools (`Read`, `Glob`, `Grep`, `BrowserPreview`,
     `Bash` subject to Plan/Goal confirmation policy per spec `00-baseline.md` §44,
     `asktool`, and explicitly `planSafeActions`-declared plugin tools),
     re-checked at nested call execution time.
   - Control-plane, recursion, and meta tools (`codemode`, `ToolSearch`,
     `new_context`, `Task`, `TaskWait`, `TaskList`, `TaskStop`,
     `EnterPlanMode`, `EnterGoalMode`, `SubmitPlan`, `SubmitGoal`) are never
     exposed inside scripts.
   - Model inference (`models.*`) is not exposed inside scripts so provider
     credentials and billing routing remain solely outside script code.
3. **Host permission enforcement, path locking, and lineage:** Every tool call
   originating inside a QuickJS script validates arguments against the target
   tool schema, runs extension `tool_call` hooks and path instruction
   preparation, obtains a unique nested `toolCallId` (`<codemodeCallId>/<seq>`),
   routes through the same `AgentTool.execute` / Python Host `tools.execute`
   approval pipeline, and emits `tool_start` / `tool_update` / `tool_end`
   envelopes carrying `nestedParentToolCallId = <codemodeCallId>` (and
   `parentToolCallId` when running inside a delegated subagent).
4. **Resource caps, constrained grammar, and structured outputs:** Each
   execution runs in a fresh worker thread with a 256 MiB QuickJS heap limit, a
   bounded deadline (default 300,000 ms), and output character bounds
   (`MAX_OUTPUT_CHARS`, further tightened by `// @options: {"max_output_tokens": ...}`).
   The `codemode` tool registers `CODEMODE_SOURCE_GRAMMAR` via
   `constrainedSampling` (`openai_lark`) for grammar-capable providers, preserves
   tool `outputSchema` / `structuredContent` return objects for typed tools
   (such as `GenerateImages`, `JevClassify`, and structured MCP/plugin tools),
   and injects read-only `searchTools()` / `describeTool()` helpers scoped to the
   caller's mode-allowed callable tools. Turn aborts and sandbox
   completion/timeout propagate immediately via `AbortSignal` to in-flight nested
   tool executions and terminate the worker thread.
5. **Production bundle assets:** `packages/agent-runtime/scripts/bundle.mjs`
   bundles `@earendil-works/pi-codemode/worker` to `chunks/codemode-worker.js`
   and copies `quickjs-wasi/quickjs.wasm` to `chunks/quickjs.wasm`, resolving
   them cleanly from standalone `dist-bundle` outside `node_modules`.

## Consequences

- Agents and read-only Plan/Goal analyses can run multi-step workspace scripts
  in a single model turn without weakening Host approvals, mode read-only
  guarantees, or subagent tool allowlists.
- `store(key, value)` / `load(key)` state is retained per session runtime in
  memory without altering Python Host SQLite schemas.
- `packages/agent-runtime` depends directly on `@earendil-works/pi-codemode`
  aligned at the pinned Pi release version (`1.7.0`), guarded by
  `scripts/check-pi-dependencies.mjs` and standalone bundle asset tests.

## Alternatives

- **Adopting `pi-coding-agent`'s built-in Codemode extension directly:**
  Rejected because it assumes `AgentSession` extension hooks, CLI settings,
  and Pi JSONL custom entries instead of Loom's Host-owned tool execution,
  mode guards, and transcript lineage.
- **Running JavaScript in-process with `vm` or `eval`:** Rejected because
  in-process evaluation shares the Node event loop, lacks memory isolation,
  and cannot terminate synchronous runaway scripts cleanly.
