import type {
  Api,
  AssistantMessage,
  Model,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { estimateTokens } from "./pi-runtime-estimates.js";
import type { CompactionPreparation, Entry } from "./pi-runtime-types.js";
import type {
  ContextCompactionRecord,
  ToolTokenUsage,
  UiMessage,
} from "@loom/shared";
import { isValidToolCall } from "./tool-call-recovery.js";
import {
  MISSING_TOOL_RESULT_PLACEHOLDER,
  TOOL_SEARCH_NAME,
  toolNameList,
  toolSearchActivatedNames,
} from "./tool-search-markers.js";
import { hostContentBlockText } from "./tool-result-blocks.js";
import { isRecord, toJsonObject, toJsonValue, usageToPi } from "./agent-messages.js";
import type { ContextBudget } from "./context-budget.js";

// pi-ai's adapter retry is disabled here so setup and mid-stream 429s share
// one runtime-owned budget instead of multiplying nested retry loops.
export const PROVIDER_REQUEST_MAX_RETRIES = 0;

/**
 * A streamed message read field by field: the SDK message union covers every
 * message kind, while a turn only reads these members off an assistant message.
 */
export type StreamMessageView = {
  content?: unknown;
  errorMessage?: unknown;
  usage?: unknown;
};

export type CheckpointPersistResult = "persisted" | "oversized" | "failed";

/**
 * A pi preparation plus the anchor the checkpoint is filed against.
 *
 * pi 0.84 dropped `firstKeptEntryId` from `CompactionPreparation`: the
 * compaction entry it writes *is* the boundary, so nothing needs to name the
 * first kept entry. We still record ours — it becomes
 * `ContextCompactionRecord.firstKeptMessageId`, which is persisted and reported
 * on `compaction_end` — so the Codex-shaped reshape below carries it alongside
 * pi's fields.
 */
export type ShapedPreparation = CompactionPreparation & {
  firstKeptEntryId?: string;
};

export type CheckpointBuildSuccess = {
  ok: true;
  checkpoint: ContextCompactionRecord;
  entries: Entry[];
  budget: ContextBudget;
  preparation: ShapedPreparation;
};

/**
 * Why a checkpoint had to fall back, recorded on the fallback's `details` so a
 * later report says more than `usage: null` does (issue #827). Deliberately a
 * closed vocabulary: provider error text can carry endpoint details, and ADR
 * 0049 keeps it out of the persisted record.
 */
export type CompactionFailureReason =
  | "no_new_history"
  | "summary_budget"
  | "summary_provider"
  | "checkpoint_oversized";

export type CheckpointBuildFailure = {
  ok: false;
  entries: Entry[];
  budget: ContextBudget;
  preparation?: ShapedPreparation;
  message: string;
  /** Recorded on the fallback checkpoint when this failure recovers to one. */
  failureReason?: CompactionFailureReason;
  tokensBefore?: number;
  /**
   * False when the failure must be reported as-is instead of falling back to a
   * retained-tail checkpoint: the build was cancelled, or the transcript has no
   * durable boundary to anchor any checkpoint to.
   */
  recoverable: boolean;
};

export type CheckpointBuild = CheckpointBuildSuccess | CheckpointBuildFailure;

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Rebuild a pi-ai tool result from a persisted tool row. Rows that never
 * finished (app quit / abort mid-tool) restore as errored results so the
 * model knows the call produced nothing. Exported for tests. */
export function toolResultFromUi(
  m: UiMessage,
  timestamp: number,
): ToolResultMessage {
  const raw: unknown = m.toolResult;
  const blocks: ToolResultMessage["content"] = [];
  const rawBlocks =
    isRecord(raw) && Array.isArray(raw.content) ? raw.content : undefined;
  if (rawBlocks) {
    for (const b of rawBlocks) {
      if (!isRecord(b)) continue;
      // Same text rule as live execution: embedded MCP resources and resource
      // links stay visible after a session restore. Binary resources have no
      // text and stay out.
      const blockText = hostContentBlockText(b);
      if (blockText !== undefined) {
        blocks.push({ type: "text", text: blockText });
      } else if (
        b.type === "image" &&
        typeof b.data === "string" &&
        typeof b.mimeType === "string"
      ) {
        blocks.push({ type: "image", data: b.data, mimeType: b.mimeType });
      }
    }
  } else if (Array.isArray(raw)) {
    // Plugin tools may return a bare content-block array; restore its text
    // and image blocks so a restart does not flatten them into JSON (#1360).
    for (const b of raw) {
      if (!isRecord(b)) continue;
      const blockText = hostContentBlockText(b);
      if (blockText !== undefined) {
        blocks.push({ type: "text", text: blockText });
      } else if (
        b.type === "image" &&
        typeof b.data === "string" &&
        typeof b.mimeType === "string"
      ) {
        blocks.push({ type: "image", data: b.data, mimeType: b.mimeType });
      }
    }
  } else if (typeof raw === "string" && raw.trim()) {
    blocks.push({ type: "text", text: raw });
  } else if (raw !== undefined && raw !== null) {
    // A host Read of an image file returns a top-level `images` array rather
    // than content blocks; restore those as real image content so the model
    // sees the picture across a restart, not just the JSON text (#1073).
    const rawObject = isRecord(raw) ? raw : undefined;
    const images = rawObject?.images;
    if (rawObject && Array.isArray(images)) {
      const rest = { ...rawObject };
      delete rest.images;
      blocks.push({ type: "text", text: safeJson(rest) });
      for (const image of images) {
        if (
          isRecord(image) &&
          typeof image.data === "string" &&
          typeof image.mimeType === "string"
        ) {
          blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
        }
      }
    } else {
      blocks.push({ type: "text", text: safeJson(raw) });
    }
  }
  const interrupted = m.toolStatus === "running";
  const rawRecord: Record<string, unknown> | undefined = isRecord(raw)
    ? raw
    : undefined;
  const rawAddedToolNames = rawRecord?.addedToolNames;
  const addedToolNames =
    m.toolName === TOOL_SEARCH_NAME
      ? toolSearchActivatedNames(rawRecord?.details, rawAddedToolNames)
      : toolNameList(rawAddedToolNames);
  if (blocks.length === 0) {
    blocks.push({
      type: "text",
      text: interrupted
        ? "[tool call was interrupted before a result was recorded]"
        : MISSING_TOOL_RESULT_PLACEHOLDER,
    });
  }
  return {
    role: "toolResult",
    toolCallId: m.toolCallId ?? "",
    toolName: m.toolName ?? "",
    content: blocks,
    ...(toJsonValue(rawRecord?.details) !== undefined || addedToolNames.length > 0
      ? {
          details: {
            ...toJsonObject(rawRecord?.details),
            ...(addedToolNames.length > 0 ? { addedToolNames } : {}),
          },
        }
      : {}),
    isError:
      interrupted ||
      m.toolStatus === "error" ||
      m.toolStatus === "denied" ||
      m.isError === true,
    timestamp,
  };
}

export function estimateToolTokenUsage(
  model: Model<Api>,
  toolCallId: string,
  toolName: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  timestamp: number,
): ToolTokenUsage | undefined {
  const toolCall = {
    role: "assistant" as const,
    content: [
      {
        type: "toolCall" as const,
        id: toolCallId,
        name: toolName,
        arguments: toJsonObject(isRecord(args) ? args : { value: args }),
      },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usageToPi(undefined),
    stopReason: "toolUse" as const,
    timestamp,
  } satisfies AssistantMessage;
  // Optional telemetry must not suppress a terminal tool event.
  if (!isValidToolCall(toolCall.content[0])) return undefined;
  const toolRow = {
    id: toolCallId,
    role: "tool" as const,
    content: safeJson(result),
    createdAt: new Date(timestamp).toISOString(),
    toolCallId,
    toolName,
    toolResult: result,
    toolStatus: isError ? ("error" as const) : ("success" as const),
    isError,
  } satisfies UiMessage;
  const resultMessage = toolResultFromUi(toolRow, timestamp);
  const argumentTokens = estimateTokens(toolCall);
  const resultTokens = estimateTokens(resultMessage);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

export function estimateVisibleResponseOutputTokens(
  message: Pick<UiMessage, "content" | "thinking">,
): number | undefined {
  const visible = `${message.thinking ?? ""}\n${message.content}`.trim();
  if (!visible) return undefined;
  return Math.max(1, Math.ceil(Array.from(visible).length / 4));
}
