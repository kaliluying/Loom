/** Batch policy only: this does not grant permissions or coordinate other agents. */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isReadOnlyBashCommand } from "./bash-readonly-classifier.js";

export type BatchExecutionPolicyOptions = {
  /**
   * Returns true only when the named subagent definition is known to be
   * read-only (no Bash/Edit/Write and no `inheritTools`).
   * Returning false or leaving this omitted fails closed to sequential for
   * mixed Task + read/write batches.
   */
  isTaskReadOnly?: (agentName: string) => boolean;
};

const DYNAMIC_BATCH_TOOLS = new Set(["Task", "Edit", "Write", "Bash"]);

export function toolExecutionMode(name: string): "parallel" | "sequential" {
  switch (name) {
    case "Read":
    case "Glob":
    case "Grep":
    case "RepoMap":
    case "SymbolSearch":
    case "ComputerPermissions":
    case "ComputerListApps":
    case "ComputerAppState":
    case "Task":
    case "Edit":
    case "Write":
    case "Bash":
      return "parallel";
    default:
      return "sequential";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolve whether an assistant tool batch may execute concurrently under
 * pi-agent-core's ordered-preparation / concurrent-execution / ordered-commit
 * contract (amended parallel-read-batches ADR):
 *
 * - Read-only `Task` delegates may overlap `Read`/`Glob`/`Grep` and disjoint
 *   `Edit`/`Write` (with `PathMutex` enforcing canonicalized shared-read /
 *   exclusive-write ordering across identical and parent-child paths).
 * - Writable or unknown `Task` delegates mixed with `Read`/`Glob`/`Grep` or
 *   `Edit`/`Write` force `"sequential"` to preserve completion boundaries.
 * - `Bash` calls run in parallel only when every `Bash` command in the batch
 *   is statically proven read-only.
 */
export function resolveBatchExecutionMode(
  assistantMessage: AssistantMessage,
  options?: BatchExecutionPolicyOptions,
): "parallel" | "sequential" | undefined {
  const toolCalls = assistantMessage.content.filter(
    (block): block is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
      block.type === "toolCall",
  );
  const names = toolCalls.map((block) => block.name);
  const hasBash = names.includes("Bash");
  if (hasBash) {
    const allBashReadOnly = toolCalls
      .filter((call) => call.name === "Bash")
      .every((call) => {
        const command = isRecord(call.arguments) ? call.arguments.command : undefined;
        return typeof command === "string" && isReadOnlyBashCommand(command);
      });
    if (!allBashReadOnly) {
      return "sequential";
    }
  }

  const hasTask = names.includes("Task");
  const hasWorkspaceTool = names.some(
    (name) =>
      name === "Read" ||
      name === "Glob" ||
      name === "Grep" ||
      name === "RepoMap" ||
      name === "SymbolSearch" ||
      name === "Edit" ||
      name === "Write",
  );
  if (hasTask && hasWorkspaceTool) {
    const isTaskReadOnly = options?.isTaskReadOnly;
    if (!isTaskReadOnly) {
      return "sequential";
    }
    const allTasksReadOnly = toolCalls
      .filter((call) => call.name === "Task")
      .every((call) => {
        const agent = isRecord(call.arguments) ? call.arguments.agent : undefined;
        return typeof agent === "string" && isTaskReadOnly(agent);
      });
    if (!allTasksReadOnly) {
      return "sequential";
    }
  }

  return undefined;
}

export function resolveTaskExecutionMode(
  lastMessage: unknown,
  options?: BatchExecutionPolicyOptions,
): "parallel" | "sequential" {
  if (
    typeof lastMessage === "object" &&
    lastMessage !== null &&
    (lastMessage as { role?: unknown }).role === "assistant" &&
    Array.isArray((lastMessage as { content?: unknown }).content) &&
    resolveBatchExecutionMode(lastMessage as AssistantMessage, options) === "sequential"
  ) {
    return "sequential";
  }
  return "parallel";
}

export function withDynamicBatchExecutionMode<
  T extends { name: string; executionMode?: "parallel" | "sequential" },
>(
  tool: T,
  getLastMessage: () => unknown,
  options?: BatchExecutionPolicyOptions,
): T {
  if (!DYNAMIC_BATCH_TOOLS.has(tool.name) || tool.executionMode !== "parallel") {
    return tool;
  }
  return Object.defineProperty(tool, "executionMode", {
    enumerable: true,
    configurable: true,
    get: () => resolveTaskExecutionMode(getLastMessage(), options),
  });
}

export function withDynamicTaskExecutionMode<
  T extends { name: string; executionMode?: "parallel" | "sequential" },
>(
  tool: T,
  getLastMessage: () => unknown,
  options?: BatchExecutionPolicyOptions,
): T {
  return withDynamicBatchExecutionMode(tool, getLastMessage, options);
}
