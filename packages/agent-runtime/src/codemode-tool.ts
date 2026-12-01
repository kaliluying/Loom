import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { toJsonObject, toJsonValue } from "./agent-messages.js";
import {
  CodemodeSandbox,
  CODEMODE_SOURCE_GRAMMAR,
  loadQuickJSWasm,
  MAX_OUTPUT_CHARS,
  parseCodemodeSource,
  type CodemodeJsonSchema,
  type CodemodeResult,
  type CodemodeTool,
  type CodemodeToolContext,
} from "@earendil-works/pi-codemode";
import {
  renderToolSample,
  renderToolSignature,
  toCodemodeIdentifier,
} from "@earendil-works/pi-codemode/declarations";
import { Type } from "typebox";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { isRecord } from "@pi-desktop/shared";
import { CONTEXT_COMPACTION_TOOL_NAME } from "./compaction-policy.js";

export const CODEMODE_TOOL_NAME = "codemode";
export const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
export const CODEMODE_DEFAULT_TIMEOUT_MS = 300_000;
const CODEMODE_INLINE_BUDGET_CHARS = 12_000;
const CODEMODE_MAX_NESTED_VALUE_CHARS = 256;
const CODEMODE_PROGRESS_THROTTLE_MS = 120;
const CHARS_PER_TOKEN = 4;
const MAX_TOOL_SEARCH_RESULTS = 20;

export const CODEMODE_EXCLUDED_TOOLS = new Set([
  CODEMODE_TOOL_NAME,
  "ToolSearch",
  CONTEXT_COMPACTION_TOOL_NAME,
  "Task",
  "TaskWait",
  "TaskList",
  "TaskStop",
  "EnterPlanMode",
  "EnterGoalMode",
  "SubmitPlan",
  "SubmitGoal",
]);

export type CodemodeNestedCallStatus = "running" | "ok" | "error" | "cancelled";

export type CodemodeNestedCall = {
  id: string;
  name: string;
  args: string;
  status: CodemodeNestedCallStatus;
  durationMs?: number;
  error?: string;
};

export type CodemodeToolDetails = {
  calls: CodemodeNestedCall[];
  ok: boolean;
  error?: string;
};

const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

const CODEMODE_PARAMETERS = Type.Object(
  {
    code: Type.String({
      description:
        "Raw JavaScript code to run inside the QuickJS sandbox (async function body; top-level await and return are supported).",
    }),
  },
  { additionalProperties: false },
);

export type CodemodeRuntimeAssets = {
  workerUrl?: URL;
  wasmPath?: string;
};

function findExistingPath(candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve bundled `codemode-worker.js` and `quickjs.wasm` when executing from
 * `dist-bundle`; fall back to `@earendil-works/pi-codemode` defaults in dev/test.
 */
export function resolveCodemodeRuntimeAssets(): CodemodeRuntimeAssets {
  const here = dirname(fileURLToPath(import.meta.url));
  const workerPath = findExistingPath([
    join(here, "chunks", "codemode-worker.js"),
    join(here, "codemode-worker.js"),
  ]);
  const wasmPath = findExistingPath([
    join(here, "chunks", "quickjs.wasm"),
    join(here, "quickjs.wasm"),
  ]);
  return {
    ...(workerPath ? { workerUrl: pathToFileURL(workerPath) } : {}),
    ...(wasmPath ? { wasmPath } : {}),
  };
}

function truncateCompact(value: unknown, maxChars = CODEMODE_MAX_NESTED_VALUE_CHARS): string {
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value) ?? "";
    } catch {
      raw = String(value);
    }
  }
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function toolResultText(result: AgentToolResult<unknown>): string {
  const textParts: string[] = [];
  for (const block of result.content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  if (textParts.length > 0) return textParts.join("\n");
  if (result.details !== undefined) {
    try {
      return JSON.stringify(result.details);
    } catch {
      return String(result.details);
    }
  }
  return "";
}

function formatJsonValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function toolOutputSchema(tool: AgentTool): CodemodeJsonSchema {
  return isRecord(tool.outputSchema)
    ? (tool.outputSchema as CodemodeJsonSchema)
    : TEXT_OUTPUT_SCHEMA;
}

function renderToolSampleForCodemode(tool: AgentTool): string {
  return renderToolSample({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as CodemodeJsonSchema,
    outputSchema: toolOutputSchema(tool),
  }).trim();
}

function createDiscoveryGlobals(
  getTools: () => readonly AgentTool[],
): CodemodeTool[] {
  const findTool = (name: string): AgentTool | undefined => {
    const query = name.trim();
    if (!query) return undefined;
    return getTools().find(
      (tool) => tool.name === query || toCodemodeIdentifier(tool.name) === query,
    );
  };
  return [
    {
      name: "searchTools",
      description:
        "Search callable workspace and MCP tools by name or description, returning matching tool names, JS identifiers, descriptions, and TypeScript signatures.",
      spread: true,
      signature:
        "(query?: string): Promise<Array<{ name: string; jsName: string; description: string; signature: string }>>",
      execute: (rawArgs) => {
        const [queryArg] = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        const query = typeof queryArg === "string" ? queryArg.trim().toLowerCase() : "";
        const tokens = query.split(/\s+/).filter(Boolean);
        const sorted = [...getTools()].sort((a, b) => a.name.localeCompare(b.name));
        const matches: Array<{
          name: string;
          jsName: string;
          description: string;
          signature: string;
        }> = [];
        for (const tool of sorted) {
          const jsName = toCodemodeIdentifier(tool.name);
          const haystack = `${tool.name}\n${jsName}\n${tool.description ?? ""}`.toLowerCase();
          if (tokens.length > 0 && !tokens.every((token) => haystack.includes(token))) {
            continue;
          }
          matches.push({
            name: tool.name,
            jsName,
            description: tool.description ?? "",
            signature: renderToolSignature({
              name: tool.name,
              inputSchema: tool.parameters as CodemodeJsonSchema,
              outputSchema: toolOutputSchema(tool),
            }),
          });
          if (matches.length >= MAX_TOOL_SEARCH_RESULTS) break;
        }
        return matches;
      },
    },
    {
      name: "describeTool",
      description:
        "Return the description and TypeScript declaration for a single callable tool by name or JS identifier, or null if unavailable.",
      spread: true,
      signature: "(name: string): Promise<string | null>",
      execute: (rawArgs) => {
        const [nameArg] = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
        if (typeof nameArg !== "string") return null;
        const tool = findTool(nameArg);
        return tool ? renderToolSampleForCodemode(tool) : null;
      },
    },
  ];
}

function renderCodemodeDescription(tools: readonly AgentTool[]): string {
  const intro = [
    "Run JavaScript that calls other workspace tools inside a sandboxed QuickJS VM.",
    "Pass raw JavaScript in `code` (not JSON, no markdown code fence), executed as an async function body where top-level `await` and `return` work. No Node APIs, filesystem, network, or timers exist inside the VM.",
    "- `await tools.<name>({ ...args })` validates arguments, applies active mode/Host permissions, and resolves to the tool's typed structured result (when available) or text output, rejecting with `Error` if denied or failed. Calls still running when the script ends are aborted.",
    "- Globals: `text(value)`, `image(dataUrlOrBlock)`, `console.log(...)`, `exit()`, `store(key, value)`, `load(key)`, `await searchTools(query)`, `await describeTool(name)`, and `ALL_TOOLS`.",
    '- Optional first line: `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.',
  ];

  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const sections: string[] = [];
  let usedChars = 0;
  let omitted = 0;
  for (const tool of sorted) {
    const id = toCodemodeIdentifier(tool.name);
    const heading = id === tool.name ? `### \`${id}\`` : `### \`${id}\` (\`${tool.name}\`)`;
    const sample = renderToolSampleForCodemode(tool);
    const entry = `${heading}\n${sample}`;
    if (usedChars + entry.length > CODEMODE_INLINE_BUDGET_CHARS && sections.length > 0) {
      omitted += 1;
      continue;
    }
    usedChars += entry.length;
    sections.push(entry);
  }

  if (sections.length === 0) {
    return intro.join("\n");
  }
  const omittedLine =
    omitted > 0
      ? `\n(${omitted} additional tools are available on \`tools.*\` — inspect them with \`await searchTools(query)\`, \`await describeTool(name)\`, or \`ALL_TOOLS\`.)`
      : "";
  return `${intro.join("\n")}\n\n## Available tools\n${sections.join("\n\n")}${omittedLine}`;
}

function formatCodemodeContent(
  result: CodemodeResult,
  maxOutputChars = MAX_OUTPUT_CHARS,
): AgentToolResult<CodemodeToolDetails>["content"] {
  const content: AgentToolResult<CodemodeToolDetails>["content"] = [];
  const header = result.ok
    ? "Script completed."
    : `Script failed (${result.error.kind}): ${result.error.message}`;
  const textOutputs: string[] = [];
  const consoleLines: string[] = [];

  for (const item of result.output) {
    if (item.type === "text") {
      if (item.console) consoleLines.push(item.text);
      else textOutputs.push(item.text);
    }
  }

  const parts: string[] = [header];
  if (textOutputs.length === 1) {
    parts.push(textOutputs[0]!);
  } else if (textOutputs.length > 1) {
    textOutputs.forEach((entry, index) => {
      parts.push(`==> text ${index + 1}/${textOutputs.length} <==\n${entry}`);
    });
  }

  if (result.ok && result.value !== undefined) {
    parts.push(formatJsonValue(result.value));
  }

  if (consoleLines.length > 0) {
    parts.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
  }

  let body = parts.join("\n\n");
  if (body.length > maxOutputChars) {
    body = `${body.slice(0, maxOutputChars)}\n\n[output truncated to ${maxOutputChars} characters]`;
  }
  content.push({ type: "text", text: body });

  for (const item of result.output) {
    if (item.type === "image") {
      content.push({ type: "image", data: item.data, mimeType: item.mimeType });
    }
  }
  return content;
}

export type CreateCodemodeToolOptions = {
  /** Callable tools allowed in the current mode/scope (already excludes codemode & meta tools). */
  getCallableTools: () => readonly AgentTool[];
  /** Authoritative mode check evaluated immediately before each nested tool call. */
  isToolAllowedInMode?: (name: string) => boolean;
  /** Runs extension hooks and path-scoped instruction preparation for a nested call. */
  prepareToolCall?: (tool: AgentTool, toolCallId: string, args: unknown) => Promise<void>;
  /** Emits nested tool_start / tool_update / tool_end envelopes linked to the codemode call. */
  emitNestedEvent: (event: AgentEventEnvelope["event"], nestedParentToolCallId: string) => void;
  /** Per-session key-value store backing `store()` / `load()`. */
  store: Map<string, unknown>;
};

export function createCodemodeTool(options: CreateCodemodeToolOptions): AgentTool {
  const callableSnapshot = options
    .getCallableTools()
    .filter((tool) => !CODEMODE_EXCLUDED_TOOLS.has(tool.name));

  return {
    name: CODEMODE_TOOL_NAME,
    label: "Codemode",
    description: renderCodemodeDescription(callableSnapshot),
    parameters: CODEMODE_PARAMETERS,
    constrainedSampling: {
      type: "grammar",
      variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR },
    },
    executionMode: "sequential",
    execute: async (
      toolCallId,
      params,
      signal,
      onUpdate,
    ): Promise<AgentToolResult<CodemodeToolDetails>> => {
      const code = isRecord(params) && typeof params.code === "string" ? params.code : "";
      if (!code.trim()) {
        return {
          content: [{ type: "text", text: "Script failed: `code` must be a non-empty JavaScript string." }],
          details: { calls: [], ok: false, error: "empty script" },
          isError: true,
        } as AgentToolResult<CodemodeToolDetails>;
      }

      let parsedTimeoutMs: number | undefined;
      let parsedMaxOutputTokens: number | undefined;
      try {
        const parsed = parseCodemodeSource(code);
        parsedTimeoutMs = parsed.options.timeoutMs;
        parsedMaxOutputTokens = parsed.options.maxOutputTokens;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Script failed (options): ${message}` }],
          details: { calls: [], ok: false, error: message },
          isError: true,
        } as AgentToolResult<CodemodeToolDetails>;
      }

      const timeoutMs =
        typeof parsedTimeoutMs === "number" && Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0
          ? Math.min(parsedTimeoutMs, CODEMODE_DEFAULT_TIMEOUT_MS)
          : CODEMODE_DEFAULT_TIMEOUT_MS;
      const maxOutputChars =
        typeof parsedMaxOutputTokens === "number" &&
        Number.isFinite(parsedMaxOutputTokens) &&
        parsedMaxOutputTokens > 0
          ? Math.min(Math.floor(parsedMaxOutputTokens * CHARS_PER_TOKEN), MAX_OUTPUT_CHARS)
          : MAX_OUTPUT_CHARS;

      const getAllowedTools = () =>
        options
          .getCallableTools()
          .filter(
            (tool) =>
              !CODEMODE_EXCLUDED_TOOLS.has(tool.name) &&
              (!options.isToolAllowedInMode || options.isToolAllowedInMode(tool.name)),
          );
      const currentTools = getAllowedTools();

      const calls: CodemodeNestedCall[] = [];
      let callCounter = 0;
      let lastUpdateAt = 0;
      let pendingUpdateTimer: ReturnType<typeof setTimeout> | undefined;

      const publishProgress = (immediate = false) => {
        if (!onUpdate) return;
        const now = Date.now();
        const flush = () => {
          pendingUpdateTimer = undefined;
          lastUpdateAt = Date.now();
          try {
            onUpdate({
              content: [{ type: "text", text: `Running codemode (${calls.length} calls)` }],
              details: { calls: calls.map((entry) => ({ ...entry })), ok: true },
            });
          } catch {
            // Progress updates are advisory.
          }
        };
        if (immediate || now - lastUpdateAt >= CODEMODE_PROGRESS_THROTTLE_MS) {
          if (pendingUpdateTimer) clearTimeout(pendingUpdateTimer);
          flush();
        } else if (!pendingUpdateTimer) {
          pendingUpdateTimer = setTimeout(flush, CODEMODE_PROGRESS_THROTTLE_MS);
        }
      };

      const sandboxTools: CodemodeTool[] = currentTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters as CodemodeJsonSchema,
        outputSchema: toolOutputSchema(tool),
        execute: async (rawArgs: unknown, toolCtx: CodemodeToolContext) => {
          if (signal?.aborted || toolCtx.signal.aborted) {
            throw new Error("Codemode execution was aborted.");
          }
          if (options.isToolAllowedInMode && !options.isToolAllowedInMode(tool.name)) {
            throw new Error(`${tool.name} is not allowed in the current mode.`);
          }

          const nestedCallId = `${toolCallId}/${++callCounter}`;
          const normalizedRawArgs = toJsonObject(rawArgs);
          const validatedArgs = validateToolArguments(
            { name: tool.name, description: tool.description, parameters: tool.parameters },
            { type: "toolCall", id: nestedCallId, name: tool.name, arguments: normalizedRawArgs },
          );

          const callRecord: CodemodeNestedCall = {
            id: nestedCallId,
            name: tool.name,
            args: truncateCompact(validatedArgs),
            status: "running",
          };
          calls.push(callRecord);
          publishProgress(true);

          const startedAt = Date.now();
          options.emitNestedEvent(
            {
              type: "tool_start",
              toolCallId: nestedCallId,
              toolName: tool.name,
              args: validatedArgs,
            },
            toolCallId,
          );

          const nestedController = new AbortController();
          const forwardAbort = () => nestedController.abort();
          if (signal?.aborted || toolCtx.signal.aborted) {
            nestedController.abort();
          } else {
            signal?.addEventListener("abort", forwardAbort, { once: true });
            toolCtx.signal.addEventListener("abort", forwardAbort, { once: true });
          }

          try {
            if (options.prepareToolCall) {
              await options.prepareToolCall(tool, nestedCallId, validatedArgs);
            }
            const nestedResult = await tool.execute(
              nestedCallId,
              validatedArgs,
              nestedController.signal,
              (partial) => {
                options.emitNestedEvent(
                  {
                    type: "tool_update",
                    toolCallId: nestedCallId,
                    partialResult: partial,
                  },
                  toolCallId,
                );
              },
            );
            const durationMs = Math.max(0, Date.now() - startedAt);
            const resultIsError =
              isRecord(nestedResult) && nestedResult.isError === true;
            const text = toolResultText(nestedResult);
            if (resultIsError) {
              callRecord.status = "error";
              callRecord.durationMs = durationMs;
              callRecord.error = truncateCompact(text || "Tool failed");
              options.emitNestedEvent(
                {
                  type: "tool_end",
                  toolCallId: nestedCallId,
                  result: nestedResult,
                  isError: true,
                },
                toolCallId,
              );
              publishProgress();
              throw new Error(text || `${tool.name} failed`);
            }
            callRecord.status = "ok";
            callRecord.durationMs = durationMs;
            options.emitNestedEvent(
              {
                type: "tool_end",
                toolCallId: nestedCallId,
                result: nestedResult,
                isError: false,
              },
              toolCallId,
            );
            publishProgress();
            if (
              tool.outputSchema !== undefined &&
              isRecord(nestedResult) &&
              nestedResult.structuredContent !== undefined
            ) {
              return toJsonValue(nestedResult.structuredContent);
            }
            return text;
          } catch (error) {
            const durationMs = Math.max(0, Date.now() - startedAt);
            const aborted = nestedController.signal.aborted || Boolean(signal?.aborted);
            const message = error instanceof Error ? error.message : String(error);
            if (callRecord.status === "running") {
              callRecord.status = aborted ? "cancelled" : "error";
              callRecord.durationMs = durationMs;
              callRecord.error = truncateCompact(message);
              options.emitNestedEvent(
                {
                  type: "tool_end",
                  toolCallId: nestedCallId,
                  result: { content: [{ type: "text", text: message }], details: { error: message } },
                  isError: true,
                },
                toolCallId,
              );
              publishProgress();
            }
            throw error instanceof Error ? error : new Error(message);
          } finally {
            signal?.removeEventListener("abort", forwardAbort);
            toolCtx.signal.removeEventListener("abort", forwardAbort);
          }
        },
      }));

      const assets = resolveCodemodeRuntimeAssets();
      const sandbox = new CodemodeSandbox({
        tools: sandboxTools,
        globals: createDiscoveryGlobals(getAllowedTools),
        timeoutMs,
        memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
        ...(assets.workerUrl ? { workerUrl: assets.workerUrl } : {}),
        ...(assets.wasmPath ? { wasm: loadQuickJSWasm(assets.wasmPath) } : {}),
      });

      let result: CodemodeResult;
      try {
        result = await sandbox.execute(code, {
          signal,
          timeoutMs,
          store: Object.fromEntries(options.store),
        });
      } finally {
        if (pendingUpdateTimer) clearTimeout(pendingUpdateTimer);
        await sandbox.close().catch(() => undefined);
      }

      if (result.ok) {
        for (const [key, value] of Object.entries(result.storeWrites.set)) {
          options.store.set(key, value);
        }
        for (const key of result.storeWrites.delete) {
          options.store.delete(key);
        }
      }

      const content = formatCodemodeContent(result, maxOutputChars);
      const details: CodemodeToolDetails = {
        calls,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.error.message }),
      };

      if (!result.ok) {
        return {
          content,
          details,
          isError: true,
        } as AgentToolResult<CodemodeToolDetails>;
      }
      return { content, details };
    },
  };
}
