import {
  addUsage,
  type MessageDiagnostic,
  type MessageUsage,
  type UiMessage,
} from "@pi-desktop/shared";
import type { AssistantActivityItem, AssistantTurnEntry, AssistantTurnPart } from "./assistant-turns";

const contentFacts = new WeakMap<UiMessage, { trimmedContent: string; hasContent: boolean }>();

/** Renderer snapshots are immutable; a same-id replacement is a new cache key. */
export function messageContentFacts(message: UiMessage) {
  let facts = contentFacts.get(message);
  if (!facts) {
    const trimmedContent = (message.content || "").trim();
    facts = { trimmedContent, hasContent: Boolean(trimmedContent) };
    contentFacts.set(message, facts);
  }
  return facts;
}

export type AssistantTurnSummary = {
  messages: UiMessage[];
  tools: UiMessage[];
  activityItems: AssistantActivityItem[];
  toolItems: Extract<AssistantActivityItem, { kind: "tool" }>[];
  generatedImages: UiMessage[];
  actionMessage?: UiMessage;
  metaMessage?: UiMessage;
  latestUsageMessage?: UiMessage;
  usage?: MessageUsage;
  diagnostics: MessageDiagnostic[];
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  hasError: boolean;
  streaming: boolean;
  hasContent: boolean;
  process: AssistantTurnPart[];
  responses: Extract<AssistantTurnPart, { kind: "message" }>[];
};

const summaries = new WeakMap<readonly AssistantTurnPart[], AssistantTurnSummary>();

/**
 * Share content facts between the transcript and composer without joining the
 * reply on a stream tick. A changed turn still scans references/metadata, not
 * old text. Key by the immutable parts snapshot, not a mutable "latest turn",
 * so deferred and retained panes can safely request older snapshots.
 */
export function getAssistantTurnSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  const cached = summaries.get(entry.parts);
  if (cached) return cached;
  const result: AssistantTurnSummary = {
    messages: [], tools: [], activityItems: [], toolItems: [], generatedImages: [],
    diagnostics: [],
    responseOutputEstimated: false, hasError: false, streaming: false,
    hasContent: false, process: [], responses: [],
  };
  const last = entry.parts.at(-1);
  const answer = last?.kind === "message" && messageContentFacts(last.message).hasContent ? last : undefined;
  for (const part of entry.parts) {
    if (part.kind === "activity") {
      result.process.push(part);
      for (const item of part.items) {
        result.activityItems.push(item);
        if (item.kind !== "tool") continue;
        result.toolItems.push(item);
        result.tools.push(item.message);
        if (item.message.toolName === "GenerateImages") result.generatedImages.push(item.message);
      }
      continue;
    }
    const message = part.message;
    result.messages.push(message);
    if (part === answer || message.error) result.responses.push(part);
    else result.process.push(part);
    if (messageContentFacts(message).hasContent) {
      result.actionMessage = message;
      result.hasContent = true;
    }
    if (
      message.modelId ||
      message.usage ||
      message.turnUsage ||
      message.responseDurationMs ||
      message.responseOutputTokens ||
      message.diagnostics?.length
    ) {
      result.metaMessage = message;
    }
    if (message.diagnostics?.length) {
      result.diagnostics.push(...message.diagnostics);
    }
    result.hasError ||= Boolean(message.error);
    result.streaming ||= message.status === "streaming";
    const duration = message.responseDurationMs;
    if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
      result.responseDurationMs = (result.responseDurationMs ?? 0) + duration;
    }
    const output = message.usage?.outputTokens ?? message.responseOutputTokens;
    if (typeof output === "number" && Number.isFinite(output) && output > 0) {
      result.responseOutputTokens = (result.responseOutputTokens ?? 0) + output;
    }
    result.responseOutputEstimated ||= (!message.usage || message.usage.outputTokens <= 0) &&
      typeof message.responseOutputTokens === "number" && message.responseOutputTokens > 0;
    if (message.usage) {
      result.latestUsageMessage = message;
    }
    result.usage = addUsage(result.usage, message.turnUsage ?? message.usage);
  }
  summaries.set(entry.parts, result);
  return result;
}

/** Do not retain duplicated reply text in the session-wide projection cache. */
export function getAssistantTurnContent(entry: AssistantTurnEntry): string {
  return getAssistantTurnSummary(entry).messages
    .map((message) => messageContentFacts(message).trimmedContent)
    .filter(Boolean)
    .join("\n\n");
}

/** Preserve a derived input when only unrelated text/thinking items changed. */
export function reuseReferences<T>(previous: readonly T[] | undefined, next: T[]): T[] {
  if (previous === next) return next;
  return previous && previous.length === next.length && previous.every((item, index) => item === next[index])
    ? previous as T[] : next;
}
