import { randomUUID } from "node:crypto";
import type { AgentSession, AgentSessionEvent, ModelRuntime, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { cumulativeDelta, streamingMessageIdentity, type AgentEvent, type AgentEventEnvelope, type UiMessage } from "@loom/shared";
import type { NativePiSessionLease } from "./native-pi-session-lease.js";
import { createStreamCoalescer, type StreamCoalescer } from "./stream-coalescer.js";
import { extractProviderReasoningDrops } from "./turn-diagnostics.js";

export type NativePiRuntimeNotifier = (envelope: AgentEventEnvelope) => void;

type NativePiSession = Pick<AgentSession, "abort" | "dispose" | "prompt" | "subscribe"> & {
  sessionManager: Pick<AgentSession["sessionManager"], "getEntry">;
};
type NativePiModelRuntime = Pick<ModelRuntime, "dispose">;

export function textContent(content: unknown): { text: string; thinking?: string } {
  if (typeof content === "string") return { text: content };
  if (!Array.isArray(content)) return { text: "" };
  const text: string[] = [];
  const thinking: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (Reflect.get(block, "type") === "text" && typeof Reflect.get(block, "text") === "string") {
      text.push(Reflect.get(block, "text"));
    }
    if (Reflect.get(block, "type") === "thinking" && typeof Reflect.get(block, "thinking") === "string") {
      thinking.push(Reflect.get(block, "thinking"));
    }
  }
  return { text: text.join("\n"), ...(thinking.length ? { thinking: thinking.join("\n") } : {}) };
}

/**
 * A projected message entry, read field by field. `AgentMessage` is the SDK's
 * whole message union; a transcript row only reads these members, and each read
 * is guarded at the point of use.
 */
export type SessionMessageView = {
  role?: unknown;
  content?: unknown;
  stopReason?: unknown;
  diagnostics?: Pick<AssistantMessage, "diagnostics">["diagnostics"];
  model?: unknown;
  provider?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  details?: unknown;
  isError?: unknown;
};

export function uiMessage(entry: SessionMessageEntry): UiMessage | undefined {
  const message = entry.message as SessionMessageView;
  const content = textContent(message.content);
  if (message.role === "user") {
    return { id: entry.id, role: "user", content: content.text, createdAt: entry.timestamp, status: "complete" };
  }
  if (message.role === "assistant") {
    const diagnostics = extractProviderReasoningDrops(message);
    return {
      id: entry.id,
      role: "assistant",
      content: content.text,
      ...(content.thinking ? { thinking: content.thinking } : {}),
      createdAt: entry.timestamp,
      status: message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "aborted" : "complete",
      ...(typeof message.model === "string" ? { modelId: message.model } : {}),
      ...(typeof message.provider === "string" ? { providerId: message.provider } : {}),
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
    };
  }
  if (message.role === "toolResult") {
    return {
      id: entry.id,
      role: "tool",
      content: content.text,
      createdAt: entry.timestamp,
      status: "complete",
      toolCallId: typeof message.toolCallId === "string" ? message.toolCallId : undefined,
      toolName: typeof message.toolName === "string" ? message.toolName : undefined,
      toolResult: message.details ?? message.content,
      toolStatus: message.isError ? "error" : "success",
      isError: message.isError === true,
    };
  }
  return undefined;
}

export class NativePiRuntime {
  private unsubscribe?: () => void;
  private turnId?: string;
  private userMessageId?: string;
  private currentAssistant?: UiMessage;
  private readonly streamSink: StreamCoalescer;
  private disposal?: Promise<void>;
  private activePrompt?: Promise<void>;

  constructor(
    readonly id: string,
    private readonly session: NativePiSession,
    private readonly modelRuntime: NativePiModelRuntime,
    private readonly lease: NativePiSessionLease,
    private readonly notify: NativePiRuntimeNotifier,
  ) {
    this.streamSink = createStreamCoalescer(notify);
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
  }

  get isRunning(): boolean {
    return this.turnId !== undefined;
  }

  get currentTurnId(): string | undefined {
    return this.turnId;
  }

  async prompt(content: string, turnId: string, userMessageId?: string): Promise<void> {
    if (this.isRunning) {
      throw Object.assign(new Error("session already has an active turn"), { errorCode: "AGENT_BUSY" });
    }
    this.lease.assertUnchanged();
    this.turnId = turnId;
    this.userMessageId = userMessageId;
    const prompt = this.session.prompt(content);
    this.activePrompt = prompt;
    try {
      await prompt;
    } catch (error) {
      // A rejected run persists nothing; close the provisional stream row so
      // the panel never keeps a bubble for a reply that never happened.
      if (this.currentAssistant) {
        this.emit({ type: "message_end", message: { ...this.currentAssistant, status: "error" } });
        this.currentAssistant = undefined;
      }
      this.turnId = undefined;
      this.userMessageId = undefined;
      throw error;
    } finally {
      if (this.activePrompt === prompt) this.activePrompt = undefined;
    }
    // SDK prompt resolves after agent_settled hooks and final persistence,
    // including retries/compaction. A rejected run emits only the error path.
    // Extension commands may also resolve without starting an agent run.
    if (this.turnId === turnId) this.settle();
  }

  assertUnchanged(): void {
    this.lease.assertUnchanged();
  }

  private settle(): void {
    if (!this.turnId) return;
    const turnId = this.turnId;
    this.turnId = undefined;
    this.userMessageId = undefined;
    this.emit({ type: "agent_end", messageIds: [] }, turnId);
  }

  async abort(expectedTurnId?: string): Promise<boolean> {
    if (!this.turnId || (expectedTurnId !== undefined && this.turnId !== expectedTurnId)) return false;
    await this.session.abort();
    return true;
  }

  dispose(): Promise<void> {
    return this.disposal ??= this.close();
  }

  private async close(): Promise<void> {
    try {
      this.unsubscribe?.();
      this.streamSink.dispose();
      this.session.dispose();
      await Promise.allSettled([this.activePrompt, this.modelRuntime.dispose()]);
    } finally {
      this.lease.release();
    }
  }

  private emit(event: AgentEvent, turnId = this.turnId): void {
    this.streamSink.push({ sessionId: this.id, turnId, ts: Date.now(), event });
  }

  private onEvent(event: AgentSessionEvent): void {
    if (event.type === "agent_start" || event.type === "turn_start") {
      this.emit({ type: event.type });
    } else if (event.type === "message_start") {
      // The durable entry id is minted when the SDK appends the finished
      // message, so the live row carries a provisional id that the renderer
      // replaces on `message_end`.
      if (event.message.role === "assistant") {
        const content = textContent((event.message as { content?: unknown }).content);
        this.currentAssistant = {
          id: randomUUID(),
          role: "assistant",
          content: content.text,
          ...(content.thinking ? { thinking: content.thinking } : {}),
          createdAt: new Date().toISOString(),
          status: "streaming",
        };
        this.emit({ type: "message_start", message: this.currentAssistant });
      }
    } else if (event.type === "message_update") {
      if (this.currentAssistant && event.message.role === "assistant") {
        const content = textContent((event.message as { content?: unknown }).content);
        const textDiff = cumulativeDelta(this.currentAssistant.content ?? "", content.text);
        const thinkingDiff = cumulativeDelta(
          this.currentAssistant.thinking ?? "",
          content.thinking ?? "",
        );
        const identity = streamingMessageIdentity(this.currentAssistant);
        this.currentAssistant = {
          ...this.currentAssistant,
          content: content.text,
          thinking: content.thinking,
          status: "streaming",
        };
        if (textDiff.delta || textDiff.reset || thinkingDiff.delta || thinkingDiff.reset) {
          this.emit({
            type: "message_update",
            stream: "delta",
            message: identity,
            ...(textDiff.delta ? { deltaText: textDiff.delta } : {}),
            ...(textDiff.reset ? { resetText: true } : {}),
            ...(thinkingDiff.delta ? { deltaThinking: thinkingDiff.delta } : {}),
            ...(thinkingDiff.reset ? { resetThinking: true } : {}),
          });
        } else {
          this.emit({ type: "message_update", message: this.currentAssistant });
        }
      }
    } else if (event.type === "turn_end") {
      this.emit({ type: "turn_end" });
    } else if (event.type === "tool_execution_start") {
      this.emit({ type: "tool_start", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
    } else if (event.type === "tool_execution_update") {
      this.emit({ type: "tool_update", toolCallId: event.toolCallId, partialResult: event.partialResult });
    } else if (event.type === "tool_execution_end") {
      this.emit({ type: "tool_end", toolCallId: event.toolCallId, result: event.result, isError: event.isError });
    }
  }

  rememberMessage(id: string): void {
    const entry = this.session.sessionManager.getEntry(id);
    if (entry?.type !== "message") return;
    const projected = uiMessage(entry);
    if (!projected) return;
    if (projected.role === "user" && this.userMessageId) {
      this.emit({ type: "user_message_persisted", optimisticMessageId: this.userMessageId, message: projected });
      this.userMessageId = undefined;
    } else if (projected.role === "assistant" && this.currentAssistant) {
      // The durable SDK entry replaces the live provisional row; the renderer
      // re-keys exactly that message id instead of guessing by role/status.
      const replacesMessageId = this.currentAssistant.id;
      this.currentAssistant = undefined;
      this.emit({ type: "message_end", message: projected, replacesMessageId });
    } else {
      if (projected.role === "assistant") this.currentAssistant = undefined;
      this.emit({ type: "message_end", message: projected });
    }
  }
}
