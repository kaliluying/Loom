import type {
  AgentEventEnvelope,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import { applyMessageUpdate } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { createNavigationIntentController } from "../../lib/navigation-intent";
import {
  dedupeSessionMessages,
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
  projectMessageEnd,
  removeLiveSessionMessage,
  restoreCappedSessionText,
  upsertLiveSessionMessage,
} from "../../lib/session-transcript";
import { getSessionMessageSnapshot, getSessionToolMessagePositions } from "../../lib/session-transcript-updates";
import { sessionReadLooksEmpty } from "../../lib/session-transcript-read";
import { isAutomationSession } from "../../lib/session-origin";
import { sessionIsArchived, type SessionMeta } from "../../lib/sidebar-preferences";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import { formatToolValue } from "../../lib/tool-display";
import { recordPaneTranscript } from "../../lib/session-panes";
import type { AppState, SessionHistoryWindow } from "../app-state";
import type { StoreAccess } from "../slices/types";

export const SESSION_TRANSCRIPT_CACHE_LIMIT = 20;
export const SESSION_TRANSCRIPT_PAGE_SIZE = 100;
export const SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;

export type SubmittedComposerDraft = {
  messageCountBeforeSend: number;
  draft: ComposerDraftSnapshot;
  abortResolution?: Promise<boolean>;
  resolveAbort?: (restored: boolean) => void;
};

export type SessionConfiguration = Pick<
  SessionSummary,
  "mode" | "providerId" | "modelId" | "thinkingLevel"
> &
  Partial<Pick<SessionSummary, "permissionMode" | "fastMode">>;

export type SessionSelection = { id: string; intent: number };

export type SessionRuntime = {
  readonly pendingNewSessionRequests: Map<string, Promise<void>>;
  readonly sessionTranscriptCache: Map<string, UiMessage[]>;
  readonly liveSessionTranscripts: Set<string>;
  readonly sessionHistoryCache: Map<string, SessionHistoryWindow>;
  readonly submittedComposerDrafts: Map<string, SubmittedComposerDraft>;
  readonly pendingSessionConfigurations: Map<string, SessionConfiguration>;
  readonly sessionConfigurationFlushes: Map<string, Promise<void>>;
  beginNavigationIntent: () => number;
  navigationIntentIsCurrent: (intent: number) => boolean;
  newSessionScopeKey: (projectPath?: string | null) => string;
  latestSessionInScope: (
    sessions: SessionSummary[],
    projectPath: string | null,
    sessionMeta: Record<string, SessionMeta>,
  ) => SessionSummary | undefined;
  liveMessageCountForSession: (
    id: string,
    state: Pick<AppState, "activeSessionId" | "messages" | "retainedTranscripts">,
  ) => number;
  cacheSessionTranscript: (
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ) => void;
  syncTranscriptProjection: (state: AppState, previous: AppState) => void;
  observeLiveMessageEvent: (envelope: AgentEventEnvelope) => boolean;
  setTranscriptUpdateFlusher: (flush: () => void) => void;
  hydrateSessionDetail: (id: string, detail: Awaited<ReturnType<typeof api.getSession>>, contentLimited: boolean) => UiMessage[];
  loadSessionDetail: (
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
    },
  ) => ReturnType<typeof api.getSession>;
  loadFullSessionMessages: (id: string, cache?: boolean) => Promise<UiMessage[] | null>;
  insertOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  retractOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  cacheBackgroundTranscriptEvent: (envelope: AgentEventEnvelope) => void;
  mergeSessionConfiguration: (
    current: SessionConfiguration | undefined,
    next: SessionConfiguration,
  ) => SessionConfiguration;
  queueWorkspaceAlignment: <T>(task: () => Promise<T>) => Promise<T>;
  beginSessionSelection: (id: string, intent: number) => SessionSelection;
  isCurrentSessionSelection: (selection: SessionSelection) => boolean;
  isSessionSelectionPending: (sessionId: string) => boolean;
  clearSessionSelection: (selection: SessionSelection) => void;
  isSessionSelectionForIntent: (intent: number) => boolean;
  recordToolStart: (
    toolCallId: string,
    value: {
      toolName: string;
      args: unknown;
      createdAt: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
    },
  ) => void;
  getToolStart: (toolCallId: string) => {
    toolName: string;
    args: unknown;
    createdAt: string;
    parentToolCallId?: string;
    nestedParentToolCallId?: string;
    agentName?: string;
  } | undefined;
  removeToolStart: (toolCallId: string) => void;
  nextPlanSyncGeneration: (sessionId: string) => number;
  planSyncGeneration: (sessionId: string) => number;
};

type LiveMessageEvent = AgentEventEnvelope & { liveMessageSequence: number };

type ToolStart = NonNullable<ReturnType<SessionRuntime["getToolStart"]>>;

export function createSessionRuntime({ get, set }: StoreAccess): SessionRuntime {
  const navigationIntents = createNavigationIntentController();
  let pendingSessionSelection: SessionSelection | null = null;
  let sessionWorkspaceQueue: Promise<unknown> = Promise.resolve();

  const pendingNewSessionRequests = new Map<string, Promise<void>>();
  const sessionTranscriptCache = new Map<string, UiMessage[]>();
  const liveSessionTranscripts = new Set<string>();
  const sessionHistoryCache = new Map<string, SessionHistoryWindow>();
  const submittedComposerDrafts = new Map<string, SubmittedComposerDraft>();
  const pendingSessionConfigurations = new Map<string, SessionConfiguration>();
  const sessionConfigurationFlushes = new Map<string, Promise<void>>();
  const sessionDetailLoads = new Map<string, ReturnType<typeof api.getSession>>();
  const liveMessageReads = new Map<string, LiveMessageEvent[]>();
  const hydratedLivePositions = new Map<string, NonNullable<Awaited<ReturnType<typeof api.getSession>>["liveMessagePosition"]>>();
  let flushTranscriptUpdates: (() => void) | undefined;
  const toolStartsByCallId = new Map<string, ToolStart>();
  const planSyncGenerations = new Map<string, number>();

  function cacheSessionTranscript(
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ): void {
    const normalized = dedupeSessionMessages(messages);
    sessionTranscriptCache.delete(id);
    sessionTranscriptCache.set(id, normalized);
    if (window) sessionHistoryCache.set(id, window);
    while (sessionTranscriptCache.size > SESSION_TRANSCRIPT_CACHE_LIMIT) {
      const oldestId = sessionTranscriptCache.keys().next().value;
      if (typeof oldestId !== "string") break;
      sessionTranscriptCache.delete(oldestId);
      sessionHistoryCache.delete(oldestId);
      liveSessionTranscripts.delete(oldestId);
      hydratedLivePositions.delete(oldestId);
    }
  }

  function hydrateSessionDetail(
    id: string,
    detail: Awaited<ReturnType<typeof api.getSession>>,
    contentLimited: boolean,
  ): UiMessage[] {
    const state = get();
    const cached = (state.activeSessionId === id ? state.messages :
      sessionTranscriptCache.get(id) ?? state.retainedTranscripts[id]) ?? [];
    const retainTail = liveSessionTranscripts.has(id) || state.runningSessions[id];
    if (!detail.session) return retainTail ? cached : [];
    const durable = detail.session.messages ?? [];
    const page = contentLimited ? restoreCappedSessionText(durable, cached) : durable;
    return mergeLiveSessionMessages(page, retainTail ? cached : []);
  }

  function observeLiveMessageEvent(envelope: AgentEventEnvelope): boolean {
    const { sessionId, turnId, liveMessageSequence } = envelope;
    if (liveMessageSequence === undefined) return true;
    switch (envelope.event.type) {
      case "message_start":
      case "message_update":
      case "message_end": {
        const position = hydratedLivePositions.get(sessionId);
        if (position && position.turnId === turnId && liveMessageSequence <= position.sequence) return false;
        break;
      }
      case "agent_start":
      case "agent_end":
      case "error":
        break;
      default:
        return true;
    }
    liveMessageReads.get(sessionId)?.push({ ...envelope, liveMessageSequence });
    return true;
  }

  function hydrateLiveMessages(
    id: string,
    detail: Awaited<ReturnType<typeof api.getSession>>,
    events: LiveMessageEvent[],
  ): void {
    const position = detail.liveMessagePosition;
    if (!position) return;
    const newer = events.filter((event) => event.liveMessageSequence > position.sequence);
    if (newer.some((event) => event.turnId !== position.turnId)) return;

    // Flush the frame batch before correcting a partial row. Replay raw frames
    // because a coalesced update can straddle the snapshot position.
    flushTranscriptUpdates?.();
    const state = get();
    const ended = newer.some(({ event }) => event.type === "agent_end" || event.type === "error");
    if (state.runningSessions[id] === false && !ended) return;
    const baseline = detail.liveMessages ?? [];
    let live = baseline;
    for (const envelope of newer) live = projectTranscriptEvent(live, envelope);
    if (ended) live = live.filter((message) => message.status !== "streaming");
    hydratedLivePositions.set(id, position);
    if (!live.length && !baseline.length) return;

    const cached = state.activeSessionId === id ? state.messages :
      sessionTranscriptCache.get(id) ?? state.retainedTranscripts[id] ?? [];
    const byId = new Map(live.map((message) => [message.id, message]));
    const dropped = new Set(baseline.filter((message) => !byId.has(message.id)).map((message) => message.id));
    const corrected = mergeLiveSessionMessages(
      cached.flatMap((message) => dropped.has(message.id) ? [] : [byId.get(message.id) ?? message]),
      live,
    );
    liveSessionTranscripts.add(id);
    cacheSessionTranscript(id, corrected);
    if (state.activeSessionId === id) set({ messages: corrected });
  }

  function loadSessionDetail(
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
    },
  ) {
    const active = sessionDetailLoads.get(id);
    if (active && options?.messageBefore === undefined) return active;
    const liveEvents: LiveMessageEvent[] = [];
    if (options?.messageBefore === undefined) liveMessageReads.set(id, liveEvents);
    const request = api.getSession(id, options).then((detail) => {
      if (detail.session && options?.messageBefore === undefined) {
        hydrateLiveMessages(id, detail, liveEvents);
        const messages = hydrateSessionDetail(id, detail, options?.contentLimit !== undefined);
        // Never cache a suspiciously empty window (issue #795): hover prefetch
        // would then re-serve that emptiness on every later open, and the
        // session could not recover without a restart.
        if (messages.length > 0 || !sessionReadLooksEmpty(detail.session)) {
          cacheSessionTranscript(id, messages, {
            messageStart: detail.session.messageStart ?? 0,
            hasMoreBefore: detail.session.hasMoreBefore === true,
            contentLimited: options?.contentLimit !== undefined,
          });
        }
      }
      return detail;
    });
    if (options?.messageBefore === undefined) sessionDetailLoads.set(id, request);
    const clear = () => {
      if (
        options?.messageBefore === undefined &&
        sessionDetailLoads.get(id) === request
      ) {
        sessionDetailLoads.delete(id);
        liveMessageReads.delete(id);
      }
    };
    void request.then(clear, clear);
    return request;
  }

  /** Every canonical writer (streaming, edits, retries) shares this cache boundary. */
  function syncTranscriptProjection(state: AppState, previous: AppState) {
    if (state.messages === previous.messages && state.activeSessionId === previous.activeSessionId) return;
    const id = state.activeSessionId;
    if (!id) return;
    if (state.runningSessions[id] || previous.runningSessions[id]) liveSessionTranscripts.add(id);
    cacheSessionTranscript(id, state.messages, state.sessionHistory[id]);
    if (state.retainedTranscripts[id] === state.messages) return;
    set((current) => current.activeSessionId === id
      ? recordPaneTranscript(current, id, current.messages) : {});
  }

  async function loadFullSessionMessages(id: string, cache = true): Promise<UiMessage[] | null> {
    const detail = await api.getSession(id);
    if (!detail.session) return null;
    const messages = detail.session.messages ?? [];
    if (cache) cacheSessionTranscript(id, messages, {
        messageStart: 0,
        hasMoreBefore: false,
      });
    return messages;
  }

  function insertOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    const state = get();
    if (state.activeSessionId === sessionId) {
      set((current) => ({
        messages: upsertLiveSessionMessage(current.messages, message),
      }));
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached) {
      sessionTranscriptCache.set(
        sessionId,
        upsertLiveSessionMessage(cached, message),
      );
    }
  }

  function retractOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    const state = get();
    if (state.activeSessionId === sessionId) {
      set((current) =>
        current.messages.includes(message)
          ? { messages: removeLiveSessionMessage(current.messages, message.id) }
          : current,
      );
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached?.includes(message)) {
      sessionTranscriptCache.set(
        sessionId,
        removeLiveSessionMessage(cached, message.id),
      );
    }
  }

  function projectTranscriptEvent(current: UiMessage[], envelope: AgentEventEnvelope): UiMessage[] {
    const { event } = envelope;
    let next = current;
    switch (event.type) {
      case "message_start":
        next = upsertLiveSessionMessage(current, event.message);
        break;
      case "message_update": {
        const normalized = dedupeSessionMessages(current);
        const index = getSessionMessageSnapshot(normalized).positions.get(event.message.id);
        const previous = index === undefined ? undefined : normalized[index];
        next = upsertLiveSessionMessage(normalized, applyMessageUpdate(previous, event));
        break;
      }
      case "message_end": {
        next = projectMessageEnd(current, event);
        break;
      }
      case "tool_start":
        next = upsertLiveSessionMessage(current, {
          id: event.toolCallId,
          role: "tool",
          content: "",
          createdAt: new Date(envelope.ts).toISOString(),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolArgs: event.args,
          toolStatus: "running",
          status: "streaming",
          ...(envelope.parentToolCallId
            ? { parentToolCallId: envelope.parentToolCallId }
            : {}),
          ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
          ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        });
        break;
      case "tool_update": {
        if (event.partialResult === undefined) return current;
        const index = getSessionToolMessagePositions(current, event.toolCallId)
          .find((position) => current[position].toolStatus === "running");
        if (index === undefined) return current;
        const existing = current[index];
        next = upsertLiveSessionMessage(current, {
          ...existing,
          content:
            typeof event.partialResult === "string"
              ? event.partialResult
              : formatToolValue(event.partialResult),
          toolResult: event.partialResult,
        });
        break;
      }
      case "tool_end": {
        const toolStart = toolStartsByCallId.get(event.toolCallId);
        const completedAt = new Date(envelope.ts).toISOString();
        const completed: UiMessage = {
          id: event.toolCallId,
          role: "tool",
          content:
            typeof event.result === "string"
              ? event.result
              : JSON.stringify(event.result, null, 2),
          createdAt: toolStart?.createdAt ?? completedAt,
          toolCallId: event.toolCallId,
          ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
          ...(toolStart ? { toolArgs: toolStart.args } : {}),
          toolCompletedAt: completedAt,
          toolDurationMs: toolStart
            ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
            : 0,
          toolStatus: event.isError ? "error" : "success",
          toolResult: event.result,
          ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
          status: "complete",
          isError: event.isError,
        };
        const existing = current.find(
          (message) => message.toolCallId === event.toolCallId,
        );
        next = existing
          ? upsertLiveSessionMessage(current, {
              ...existing,
              ...completed,
              toolName: existing.toolName ?? completed.toolName,
              toolArgs: existing.toolArgs ?? completed.toolArgs,
              createdAt: existing.createdAt || completed.createdAt,
            })
          : upsertLiveSessionMessage(current, completed);
        break;
      }
      default:
        return current;
    }

    return next;
  }

  function cacheBackgroundTranscriptEvent(envelope: AgentEventEnvelope): void {
    const { sessionId } = envelope;
    const state = get();
    const current =
      sessionTranscriptCache.get(sessionId) ?? state.retainedTranscripts[sessionId];
    if (!current) return;

    const next = projectTranscriptEvent(current, envelope);
    if (next === current) return;
    liveSessionTranscripts.add(sessionId);
    cacheSessionTranscript(
      sessionId,
      next,
      sessionHistoryCache.get(sessionId) ?? state.sessionHistory[sessionId],
    );
  }

  function queueWorkspaceAlignment<T>(task: () => Promise<T>): Promise<T> {
    const next = sessionWorkspaceQueue.then(task, task);
    sessionWorkspaceQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function recordToolStart(toolCallId: string, value: ToolStart): void {
    if (toolStartsByCallId.size >= 512) {
      const oldest = toolStartsByCallId.keys().next().value;
      if (oldest !== undefined) toolStartsByCallId.delete(oldest);
    }
    toolStartsByCallId.set(toolCallId, value);
  }

  return {
    pendingNewSessionRequests,
    sessionTranscriptCache,
    liveSessionTranscripts,
    sessionHistoryCache,
    syncTranscriptProjection,
    observeLiveMessageEvent,
    setTranscriptUpdateFlusher: (flush) => { flushTranscriptUpdates = flush; },
    submittedComposerDrafts,
    pendingSessionConfigurations,
    sessionConfigurationFlushes,
    beginNavigationIntent: () => navigationIntents.begin(),
    navigationIntentIsCurrent: (intent) => navigationIntents.isCurrent(intent),
    newSessionScopeKey: (projectPath) =>
      normalizeProjectPath(projectPath) ?? "<temporary>",
    latestSessionInScope: (sessions, projectPath, sessionMeta) =>
      sessions
        .filter(
          (session) =>
            !isAutomationSession(session) &&
            sessionMatchesProject(session, projectPath),
        )
        .sort((a, b) => {
          const aUpdated = Date.parse(a.updatedAt);
          const bUpdated = Date.parse(b.updatedAt);
          const aTime = Number.isFinite(aUpdated) ? aUpdated : 0;
          const bTime = Number.isFinite(bUpdated) ? bUpdated : 0;
          return bTime - aTime || b.id.localeCompare(a.id);
        })
        .find((session) => !sessionIsArchived(session.id, sessionMeta)),
    liveMessageCountForSession: (id, state) =>
      state.activeSessionId === id
        ? state.messages.length
        : sessionTranscriptCache.get(id)?.length ??
          state.retainedTranscripts[id]?.length ??
          0,
    cacheSessionTranscript,
    hydrateSessionDetail,
    loadSessionDetail,
    loadFullSessionMessages,
    insertOptimisticUserMessage,
    retractOptimisticUserMessage,
    cacheBackgroundTranscriptEvent,
    mergeSessionConfiguration: (current, next) => {
      if (!current) return next;
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(next)) {
        if (value !== undefined) merged[key] = value;
      }
      return merged as SessionConfiguration;
    },
    queueWorkspaceAlignment,
    beginSessionSelection: (id, intent) => {
      const selection = { id, intent };
      pendingSessionSelection = selection;
      return selection;
    },
    isCurrentSessionSelection: (selection) =>
      pendingSessionSelection === selection,
    isSessionSelectionPending: (sessionId) =>
      pendingSessionSelection?.id === sessionId,
    clearSessionSelection: (selection) => {
      if (pendingSessionSelection === selection) pendingSessionSelection = null;
    },
    isSessionSelectionForIntent: (intent) =>
      pendingSessionSelection?.intent === intent,
    recordToolStart,
    getToolStart: (toolCallId) => toolStartsByCallId.get(toolCallId),
    removeToolStart: (toolCallId) => toolStartsByCallId.delete(toolCallId),
    nextPlanSyncGeneration: (sessionId) => {
      const next = (planSyncGenerations.get(sessionId) ?? 0) + 1;
      planSyncGenerations.set(sessionId, next);
      return next;
    },
    planSyncGeneration: (sessionId) => planSyncGenerations.get(sessionId) ?? 0,
  };
}

export function sessionMessagesCoverLiveTail(
  durable: UiMessage[],
  live: UiMessage[] | undefined,
): boolean {
  return durableCoversLiveSessionMessages(durable, live);
}
