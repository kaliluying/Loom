import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { CompactionEntry, Entry, MessageEntry } from "./pi-runtime-types.js";
import {
  formatSessionMessage,
  hostedSearchFromMessage,
  withoutReasoningReplayPlaceholder,
  type AgentEventEnvelope,
  type ContextCompactionRecord,
  type UiMessage,
} from "@loom/shared";
import {
  isRecord,
  timestampMs,
  toJsonObject,
  toJsonValue,
  usageToPi,
} from "./agent-messages.js";
import { apiBindingForProviderModel, type RuntimeProviderConfig } from "./provider-binding.js";
import { orderSystemRows, type SystemTranscriptJournal } from "./system-transcript-journal.js";
import { restoreHostedSearchReplay } from "./hosted-search-replay.js";
import { promptContent, runtimeAttachmentFromMessage } from "./runtime-prompt.js";
import { dedupeToolCallMessages, reportDuplicateToolCallDrop } from "./tool-call-dedupe.js";
import { retainedTailForContext } from "./compaction-tail.js";
import { toolResultFromUi } from "./runtime-helpers.js";

/**
 * Minimal host contract required by the session history & transcript helpers.
 * Keeps persistence/replay conversion independent from `DesktopAgentRuntime`.
 */
export interface RuntimeSessionHistoryHost {
  readonly sessionId: string;
  readonly provider: RuntimeProviderConfig;
  readonly model: Model<Api>;
  readonly systemJournal: SystemTranscriptJournal;
  readonly fullEntries: MessageEntry[];
  readonly fullEntryIds: Set<string>;
  readonly activeCompaction: ContextCompactionRecord | undefined;
  getCurrentAssistant(): UiMessage | undefined;
  setCurrentAssistant(message: UiMessage): void;
  emit(event: AgentEventEnvelope["event"], turnId?: string): void;
}

export function historyToEntries(
  host: Pick<RuntimeSessionHistoryHost, "provider" | "model" | "systemJournal">,
  history: UiMessage[],
): MessageEntry[] {
  const api = apiBindingForProviderModel(host.provider).api;
  const deepSeekCompletionsReplay =
    api === "openai-completions" &&
    (
      host.model.compat as
        | { requiresReasoningContentOnAssistantMessages?: boolean }
        | undefined
    )?.requiresReasoningContentOnAssistantMessages === true;
  const entries: MessageEntry[] = [];
  const append = (id: string, message: AgentMessage): MessageEntry => {
    const entry: MessageEntry = {
      type: "message",
      id,
      seq: entries.length,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: timestampMs(message.timestamp),
      message,
    };
    entries.push(entry);
    return entry;
  };
  // Tool rows attach their calls to the assistant message that made them
  // (the nearest one above), keeping each call adjacent to its result as
  // the provider APIs require.
  let toolCarrier: AssistantMessage | undefined;
  for (const m of orderSystemRows(history)) {
    // Subagent rows belong to the transcript and to review, never to the
    // parent's model context (ADR 0062): the parent only ever saw the `Task`
    // report, and replaying a delegate's messages would both contradict that
    // and reintroduce the context cost delegation exists to avoid.
    if (m.parentToolCallId) continue;
    const timestamp = Date.parse(m.createdAt) || Date.now();
    if (m.role === "system" && m.modelSystem) {
      // An update recorded while a tool ran sits between the call and its
      // result. It keeps the carrier: Pi holds the update until the results
      // are written, which is the shape the live request had.
      append(m.id, host.systemJournal.restore(m));
    } else if (m.role === "user") {
      toolCarrier = undefined;
      const attachments = (m.attachments ?? []).map((attachment) =>
        runtimeAttachmentFromMessage(attachment, attachment.data),
      );
      const content = promptContent({
        text: m.sessionMessage
          ? formatSessionMessage(m.content, m.sessionMessage)
          : m.content,
        attachments,
      });
      if (
        !(m.content || "").trim() &&
        !attachments.some((attachment) => attachment.data)
      ) {
        continue;
      }
      append(m.id, { role: "user", content, timestamp });
    } else if (m.role === "assistant") {
      toolCarrier = undefined;
      // Failed provider responses belong in the transcript for diagnosis,
      // but must never become model context on the next turn.
      if (m.status === "error" || m.isError || m.error) continue;
      const content: AssistantMessage["content"] = [];
      // A replay placeholder the model echoed is not its reasoning; sending
      // it back is what kept the model continuing it (#1945).
      const thinking = withoutReasoningReplayPlaceholder(m.thinking ?? "");
      if (thinking.trim()) {
        // Completions DeepSeek replay needs thinkingSignature so convertMessages
        // maps the block to reasoning_content instead of dropping it (#296).
        content.push({
          type: "thinking" as const,
          thinking,
          ...(deepSeekCompletionsReplay
            ? { thinkingSignature: "reasoning_content" as const }
            : {}),
        });
      }
      content.push(...restoreHostedSearchReplay(m.hostedSearch));
      if (m.content?.trim()) {
        content.push({ type: "text" as const, text: m.content });
      }
      // Kept even when empty: a call-only turn has no text of its own and
      // becomes the carrier for the tool rows that follow. Assistants that
      // end up with no content and no calls are dropped at the end.
      const assistant: AssistantMessage = {
        role: "assistant",
        content,
        api,
        // Persisted providerId identifies a local account; Pi compares its
        // vendor identity to decide whether native thinking can be replayed.
        // Keep known account/model switches distinct; legacy rows have no
        // source identity and retain the existing current-model fallback.
        provider:
          !m.providerId || m.providerId === host.provider.id
            ? host.model.provider
            : m.providerId,
        model: m.modelId || host.model.id,
        usage: usageToPi(m.usage),
        stopReason: "stop",
        timestamp,
      };
      append(m.id, assistant);
      toolCarrier = assistant;
    } else if (m.role === "tool") {
      if (!m.toolCallId || !m.toolName) continue;
      if (!toolCarrier) {
        // Tool row whose assistant row was lost (truncated branch):
        // synthesize a carrier so the call/result pair stays well-formed.
        toolCarrier = {
          role: "assistant",
          content: [],
          api,
          provider: host.model.provider,
          model: host.model.id,
          usage: usageToPi(undefined),
          stopReason: "toolUse",
          timestamp,
        };
        append(`${m.id}:carrier`, toolCarrier);
      }
      toolCarrier.content.push({
        type: "toolCall",
        id: m.toolCallId,
        name: m.toolName,
        arguments: toJsonObject(m.toolArgs),
      });
      toolCarrier.stopReason = "toolUse";
      append(m.id, toolResultFromUi(m, timestamp));
    }
  }
  return entries.filter(
    (entry) =>
      entry.message.role !== "assistant" || entry.message.content.length > 0,
  );
}

/**
 * Guarantee unique `tool_use` ids across a provider request (issue #718).
 */
export function dropDuplicateToolCallsForSession(
  sessionId: string,
  messages: AgentMessage[],
): AgentMessage[] {
  const drop = dedupeToolCallMessages(messages);
  reportDuplicateToolCallDrop(sessionId, drop);
  return drop.messages;
}

export function entriesWithCompaction(
  host: Pick<RuntimeSessionHistoryHost, "fullEntries" | "systemJournal" | "activeCompaction">,
  checkpoint: ContextCompactionRecord | undefined = host.activeCompaction,
): Entry[] {
  const entries: Entry[] = [...host.fullEntries];
  if (!checkpoint) return entries;
  if (isRecord(checkpoint.details) && checkpoint.details.systemMessageJson) {
    host.systemJournal.rememberCheckpoint(checkpoint.details.systemMessageJson);
  }
  const throughIndex = entries.findIndex(
    (entry) => entry.id === checkpoint.throughMessageId,
  );
  if (throughIndex < 0) return entries;
  const compactionEntry: CompactionEntry = {
    type: "compaction",
    id: checkpoint.id,
    seq: throughIndex + 1,
    parentId: checkpoint.throughMessageId,
    timestamp: timestampMs(checkpoint.createdAt),
    summary: checkpoint.summary,
    tokensBefore: checkpoint.tokensBefore,
    // pi 0.84 dereferences `retainedTail` unconditionally when it finds a
    // previous compaction entry, so a checkpoint restored without a usable
    // tail has to read as empty rather than absent.
    retainedTail:
      retainedTailForContext(checkpoint.retainedTail, checkpoint.details) ?? [],
    details: toJsonValue(checkpoint.details),
    // Desktop-owned checkpoints are not pi extension-hook compactions.
    fromHook: false,
    usage: checkpoint.usage as Usage | undefined,
  };
  entries.splice(throughIndex + 1, 0, compactionEntry);
  // Inserting mid-path breaks the seq/position correspondence the rest of
  // this file maintains. Renumber into fresh objects: `fullEntries` holds the
  // live entries and must not be mutated through the copy.
  return entries.map((entry, seq) =>
    entry.seq === seq ? entry : { ...entry, seq },
  );
}

export function appendLiveEntry(
  host: Pick<RuntimeSessionHistoryHost, "fullEntries" | "fullEntryIds">,
  id: string,
  message: AgentMessage,
): void {
  if (!id || host.fullEntryIds.has(id)) return;
  host.fullEntryIds.add(id);
  host.fullEntries.push({
    type: "message",
    id,
    seq: host.fullEntries.length,
    parentId: host.fullEntries.at(-1)?.id ?? null,
    timestamp: timestampMs(message.timestamp),
    message,
  });
}

export function applyHostedSearchToAssistant(
  host: Pick<RuntimeSessionHistoryHost, "getCurrentAssistant" | "setCurrentAssistant" | "emit">,
  message: AssistantMessage,
): void {
  const current = host.getCurrentAssistant();
  if (!current) return;
  const next = hostedSearchFromMessage({
    content: message.content,
    citations: message.hostedSearchCitations,
  });
  if (!next) return;
  const previous = current.hostedSearch;
  if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
  const updated: UiMessage = {
    ...current,
    hostedSearch: next,
  };
  host.setCurrentAssistant(updated);
  host.emit({ type: "message_update", message: updated });
}
