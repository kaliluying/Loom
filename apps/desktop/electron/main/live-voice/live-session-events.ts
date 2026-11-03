import type { AgentEvent, SessionSource } from "@pi-desktop/shared";
import type { AgentSidecar } from "../agent-sidecar";

type SidecarPort = Pick<AgentSidecar, "onNotification">;

export type LiveSessionWorkEvent =
  | { kind: "started"; sessionId: string; turnId: string; idempotencyKey?: string }
  | { kind: "waiting"; sessionId: string; turnId: string; state: "waiting-permission" | "waiting-input"; idempotencyKey?: string }
  | { kind: "terminal"; sessionId: string; turnId: string; status: "completed" | "failed" | "interrupted" | "canceled"; idempotencyKey?: string; resultText?: string; resultMessageId?: string };

export function subscribeLiveSessionEvents(input: {
  sessionId: string;
  source: SessionSource;
  sidecar: SidecarPort | null;
  isInterrupted: (sessionId: string, turnId: string) => boolean;
  onEvent: (event: LiveSessionWorkEvent) => void;
}): (() => void) | null {
  if (input.source === "desktop") return null;
  const results = new Map<string, { text: string; messageId?: string }>();
  const onAgentEvent = (sessionId: string, turnId: string | undefined, event: AgentEvent, idempotencyKey?: string, parentToolCallId?: string, agentName?: string) => {
    if (sessionId !== input.sessionId || !turnId) return;
    if (event.type === "agent_start" || event.type === "turn_start") {
      input.onEvent({ kind: "started", sessionId, turnId, ...(idempotencyKey ? { idempotencyKey } : {}) });
      return;
    }
    if (event.type === "message_end" && event.message.role === "assistant" && !parentToolCallId && !agentName) {
      results.set(turnId, {
        text: typeof event.message.content === "string" ? event.message.content : "",
        messageId: event.message.id,
      });
      return;
    }
    if (event.type === "error") {
      const status = input.isInterrupted(sessionId, turnId) ? "interrupted" : "failed";
      const result = results.get(turnId);
      input.onEvent({ kind: "terminal", sessionId, turnId, status, ...(idempotencyKey ? { idempotencyKey } : {}), ...(result?.text ? { resultText: result.text } : {}), ...(result?.messageId ? { resultMessageId: result.messageId } : {}) });
      results.delete(turnId);
      return;
    }
    if (event.type === "agent_end") {
      const status = input.isInterrupted(sessionId, turnId) ? "interrupted" : "completed";
      const result = results.get(turnId);
      input.onEvent({ kind: "terminal", sessionId, turnId, status, ...(idempotencyKey ? { idempotencyKey } : {}), ...(result?.text ? { resultText: result.text } : {}), ...(result?.messageId ? { resultMessageId: result.messageId } : {}) });
      results.delete(turnId);
    }
  };

  if (input.source === "pi-native") {
    if (!input.sidecar) return null;
    return input.sidecar.onNotification((method, params) => {
      if (method !== "native.agent.event" || !isRecord(params) || params.sessionId !== input.sessionId || typeof params.turnId !== "string") return;
      const event = params.event;
      if (!isRecord(event) || typeof event.type !== "string") return;
      onAgentEvent(input.sessionId, params.turnId, event as unknown as AgentEvent);
    });
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}
