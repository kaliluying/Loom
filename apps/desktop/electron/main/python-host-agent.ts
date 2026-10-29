import { randomUUID } from "node:crypto";
import { AgentSidecar } from "./agent-sidecar.ts";
import type { SidecarHostLink } from "@pi-desktop/host-runtime";
import {
  PythonHostClient,
  type HostSession,
  type HostTurnCancellation,
  type HostTurnAdmission,
  type HostTurnResult,
} from "./python-host-client.ts";

export type PythonHostTurnEvent = {
  sessionId: string;
  turnId: string;
  ts: number;
  event: Record<string, unknown>;
};

export type PythonHostTurnProposal = {
  turnId: string;
  sessionId: string;
  runtimeGeneration: number;
  owner: string;
  leaseToken: string;
  status: "completed" | "error" | "cancelled";
  messages: unknown[];
  usage?: unknown;
  notification?: unknown;
  errorCode?: string;
};

type PythonHostAgentOptions = {
  client: PythonHostClient;
  runtimeGeneration?: number;
  owner?: string;
  onEvent?: (event: PythonHostTurnEvent) => void;
  onStderr?: (text: string) => void;
};

type RuntimeSession = HostSession & { messages?: unknown[] };

type ActivePythonHostTurn = {
  admission: HostTurnAdmission;
  sidecar: AgentSidecar;
  markTerminal: () => void;
  cancellationRequested: boolean;
};

function parseMessages(session: HostSession): unknown[] {
  return (session.messagesJson ?? []).flatMap((encoded) => {
    try {
      const message = JSON.parse(encoded) as unknown;
      return message && typeof message === "object" ? [message] : [];
    } catch {
      throw new Error("Python Host returned an invalid transcript message");
    }
  });
}

function runtimeSession(session: HostSession): RuntimeSession {
  return { ...session, messages: parseMessages(session) };
}

function messageId(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const id = (message as { id?: unknown }).id;
  return typeof id === "string" && id ? id : undefined;
}

function appendUnique(target: unknown[], message: unknown): void {
  const id = messageId(message);
  if (id && target.some((item) => messageId(item) === id)) return;
  target.push(message);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; errorCode?: unknown };
  return typeof candidate.errorCode === "string"
    ? candidate.errorCode
    : typeof candidate.code === "string"
      ? candidate.code
      : undefined;
}

/** Main-owned bridge for the isolated Python Host turn proof. */
export class PythonHostAgent {
  private readonly runtimeGeneration: number;
  private readonly owner: string;
  private readonly options: PythonHostAgentOptions;
  private readonly activeTurns = new Map<string, ActivePythonHostTurn>();

  constructor(options: PythonHostAgentOptions) {
    this.options = options;
    this.runtimeGeneration = options.runtimeGeneration ?? 1;
    this.owner = options.owner ?? "electron-main";
  }

  async getSession(sessionId: string): Promise<RuntimeSession> {
    return runtimeSession(await this.options.client.getSession(sessionId));
  }

  async commitProposal(proposal: PythonHostTurnProposal): Promise<HostTurnResult> {
    return this.options.client.commitTurnResult(proposal);
  }

  activeTurn(sessionId: string): HostTurnAdmission | undefined {
    return this.activeTurns.get(sessionId)?.admission;
  }

  async cancelTurn(input: {
    turnId: string;
    sessionId: string;
    leaseToken?: string;
    idempotencyKey?: string;
  }): Promise<HostTurnCancellation> {
    const active = this.activeTurns.get(input.sessionId);
    const cancellation = await this.options.client.cancelTurn({
      turnId: input.turnId,
      sessionId: input.sessionId,
      runtimeGeneration: active?.admission.runtimeGeneration ?? this.runtimeGeneration,
      owner: active?.admission.owner ?? this.owner,
      leaseToken: input.leaseToken ?? active?.admission.leaseToken,
      idempotencyKey: input.idempotencyKey,
    });
    if (active?.admission.turnId !== input.turnId || cancellation.status !== "cancellation_requested") {
      return cancellation;
    }
    active.cancellationRequested = true;
    await active.sidecar.call("agent.abort", {
      sessionId: input.sessionId,
      turnId: input.turnId,
    });
    active.markTerminal();
    return cancellation;
  }

  async runTurn(input: {
    sessionId: string;
    content: string;
    provider: Record<string, unknown>;
    projectPath: string;
    userMessageId?: string;
  }): Promise<{ admission: HostTurnAdmission; result: HostTurnResult; events: PythonHostTurnEvent[] }> {
    const admission = await this.options.client.beginTurn(
      input.sessionId,
      this.runtimeGeneration,
      this.owner,
    );
    await this.getSession(input.sessionId);
    const userMessage = {
      id: input.userMessageId ?? randomUUID(),
      role: "user",
      content: input.content,
      status: "complete",
      createdAt: new Date().toISOString(),
    };
    const staged: unknown[] = [];
    const terminalEvents: PythonHostTurnEvent[] = [];
    let usage: unknown;
    let failureCode: string | undefined;
    let terminalResolve: (() => void) | undefined;
    let terminalReject: ((error: Error) => void) | undefined;
    const terminal = new Promise<void>((resolve, reject) => {
      terminalResolve = resolve;
      terminalReject = reject;
    });
    const sidecar = new AgentSidecar(this.options.onStderr);
    const hostLink: SidecarHostLink = {
      call: async <T>(method: string, params: unknown = {}): Promise<T> => {
        const inputParams = params as Record<string, unknown>;
        if (method === "session.get") {
          return { session: await this.getSession(String(inputParams.id ?? input.sessionId)) } as T;
        }
        if (method === "session.appendMessage") {
          if (String(inputParams.sessionId ?? input.sessionId) !== input.sessionId) {
            throw new Error("session scope mismatch");
          }
          appendUnique(staged, inputParams.message);
          return { ok: true } as T;
        }
        if (method === "tools.execute") {
          throw Object.assign(new Error("tools are unavailable in a no-tool turn"), {
            errorCode: "TOOL_NOT_ALLOWED",
          });
        }
        if (method === "tools.list") return { tools: [] } as T;
        if (method === "app.health") return { ok: true } as T;
        throw Object.assign(new Error(`Python Host bridge does not expose ${method}`), {
          errorCode: "HOST_METHOD_NOT_ALLOWED",
        });
      },
      onNotification: () => () => undefined,
      onExit: (handler) => sidecar.onExit(handler),
    };
    const events: PythonHostTurnEvent[] = [];
    const unsubscribe = sidecar.onNotification((method, params) => {
      if (method !== "agent.event" || !params || typeof params !== "object") return;
      const event = params as PythonHostTurnEvent;
      if (event.sessionId !== input.sessionId || event.turnId !== admission.turnId) return;
      events.push(event);
      this.options.onEvent?.(event);
      if (!event.event || typeof event.event !== "object") return;
      const type = event.event.type;
      if (type === "usage") usage = event.event.usage;
      if (type === "error") {
        const error = event.event.error;
        failureCode = errorCode(error) ?? "PROVIDER_ERROR";
      }
      if (type === "message_end") {
        const message = event.event.message;
        if (message && typeof message === "object") appendUnique(staged, message);
      }
      if (type === "agent_end") {
        terminalEvents.push(event);
        terminalResolve?.();
      }
    });
    sidecar.setHost(hostLink);
    const activeTurn: ActivePythonHostTurn = {
      admission,
      sidecar,
      markTerminal: () => terminalResolve?.(),
      cancellationRequested: false,
    };
    this.activeTurns.set(input.sessionId, activeTurn);
    try {
      await sidecar.call("agent.prompt", {
        sessionId: input.sessionId,
        turnId: admission.turnId,
        userMessageId: userMessage.id,
        content: input.content,
        mode: "agent",
        provider: input.provider,
        thinkingLevel: "off",
        commandShell: {
          id: "bash",
          label: "Bash",
          dialect: "posix",
          available: true,
          isDefault: true,
        },
        projectPath: input.projectPath,
      });
      await terminal;
      const messages: unknown[] = [];
      appendUnique(messages, userMessage);
      for (const message of staged) appendUnique(messages, message);
      if (!messages.some((message) => (message as { role?: unknown })?.role === "assistant")) {
        appendUnique(messages, {
          id: `assistant-${admission.turnId}`,
          role: "assistant",
          content: activeTurn.cancellationRequested
            ? "The turn was cancelled."
            : failureCode
              ? "The provider failed before producing a response."
              : "",
          status: activeTurn.cancellationRequested || failureCode ? "error" : "complete",
          createdAt: new Date().toISOString(),
          ...((activeTurn.cancellationRequested || failureCode)
            ? { error: activeTurn.cancellationRequested ? "USER_CANCELLED" : failureCode }
            : {}),
        });
      }
      const status = activeTurn.cancellationRequested
        ? "cancelled"
        : failureCode
          ? "error"
          : "completed";
      const proposal: PythonHostTurnProposal = {
        turnId: admission.turnId,
        sessionId: input.sessionId,
        runtimeGeneration: admission.runtimeGeneration,
        owner: admission.owner,
        leaseToken: admission.leaseToken,
        status,
        messages,
        ...(usage === undefined ? {} : { usage }),
        notification: {
          kind: "turn",
          turnId: admission.turnId,
          status,
          unread: true,
        },
        ...(failureCode ? { errorCode: failureCode } : {}),
      };
      try {
        const result = await this.commitProposal(proposal);
        return { admission, result, events };
      } catch (error) {
        Object.assign(error instanceof Error ? error : new Error(String(error)), { proposal });
        throw error;
      }
    } catch (error) {
      terminalReject?.(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      unsubscribe();
      if (this.activeTurns.get(input.sessionId) === activeTurn) {
        this.activeTurns.delete(input.sessionId);
      }
      await sidecar.dispose();
    }
  }
}
