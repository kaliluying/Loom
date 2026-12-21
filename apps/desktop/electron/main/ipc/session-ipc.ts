import { shell } from "electron";
import { isAbsolute, join, relative, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import {
  ErrorCodes,
  IPC,
  type Mode,
  APP_NAME,
  type SessionThinkingLevel,
} from "@loom/shared";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { PluginRuntime } from "../plugin-runtime";
import { readSessionCollaboration } from "../services/session-collaboration";
import { localNativeProjectPaths, searchSessionsAcrossSources } from "../services/session-search";
import { scopedRegistrar, type IpcRegistrar } from "./types";
import type { HostAgentTurn } from "../host-agent-turn";
import type { ProviderCatalogRuntime } from "../runtime/provider-catalog";
import { errorCodeOf } from "../coded-error";

type RuntimeSession = {
  id?: string;
  projectPath?: string | null;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
  [key: string]: unknown;
};

/** Session rows sort newest first; a row without a timestamp sinks to the end. */
function updatedAtKey(session: unknown): string {
  if (typeof session !== "object" || session === null) return "";
  const updatedAt = (session as { updatedAt?: unknown }).updatedAt;
  return typeof updatedAt === "string" ? updatedAt : "";
}

function rejectNativeMutation(sessionId: unknown, action: string): void {
  if (typeof sessionId === "string" && sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error(`Native Pi session ${action} is not supported`), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
}

export type SessionIpcDependencies = {
  registrar: IpcRegistrar;
  hostAgentTurn?: HostAgentTurn;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  activeTurns: ReadonlyMap<string, string>;
  sessionProjects: Map<string, string | null>;
  persistenceOutbox: PersistenceOutbox;
  logger: Pick<Logger, "app">;
  plugins: Pick<PluginRuntime, "broadcastEvent">;
  sessionCapabilityContext: ProviderCatalogRuntime["sessionCapabilityContext"];
  enrichSession: ProviderCatalogRuntime["enrichSession"];
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  beginTranscriptRewrite: (sessionId: string) => {
    commit: () => void;
    rollback: () => void;
  };
  forgetTranscriptRewriteHistory: (sessionId: string) => void;
  stripWinLongPrefix: (path: string) => string;
};

export function registerSessionIpc({
  registrar,
  hostAgentTurn,
  getHost,
  getSidecar,
  dataDir,
  activeTurns,
  sessionProjects,
  persistenceOutbox,
  logger,
  plugins,
  sessionCapabilityContext,
  enrichSession,
  acquireSessionOperation,
  beginTranscriptRewrite,
  forgetTranscriptRewriteHistory,
  stripWinLongPrefix,
}: SessionIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const { handle } = scopedRegistrar(registrar, () => {
    host = getHost();
    sidecar = getSidecar();
  });

  /**
   * The shared gate for transcript-rewrite entrances — replacement, bounded
   * mutations and revision activation all rewrite the host-side transcript.
   * Each entrance uses this boundary rather than remembering its own
   * (#1612, #1613): refuse while a turn is running (consistent with fork and
   * move), serialize overlapping operations per session, and drain the
   * persistence outbox so writes queued before the rewrite land in the old
   * transcript rather than replaying into the new one. The persistence fence
   * also holds callbacks delivered after that drain: successful rewrites
   * invalidate pre-rewrite turns, while failed rewrites replay their events.
   * The sidecar runtime is dropped after the drain so the next prompt reseeds
   * from the rewritten transcript instead of replaying the discarded branch
   * in memory.
   */
  const runTranscriptRewrite = async <T>(
    sessionId: string,
    purpose: string,
    currentHost: HostProcess,
    run: () => Promise<T>,
    options: { strictDrain?: boolean; didRewrite?: (result: T) => boolean } = {},
  ): Promise<T> => {
    rejectNativeMutation(sessionId, purpose);
    const releaseSessionOperation = await acquireSessionOperation(sessionId);
    let rewriteFence: ReturnType<typeof beginTranscriptRewrite> | undefined;
    try {
      if (activeTurns.has(sessionId)) {
        throw Object.assign(
          new Error("Cannot rewrite the transcript of a running session"),
          { errorCode: ErrorCodes.AGENT_BUSY },
        );
      }
      rewriteFence = beginTranscriptRewrite(sessionId);
      if (options.strictDrain) {
        await persistenceOutbox.prepareSessionMutation(sessionId, () => currentHost);
      } else {
        await persistenceOutbox.prepareSessionReplacement(sessionId, () => currentHost);
      }
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
      }
      const result = await run();
      if (options.didRewrite?.(result) === false) rewriteFence.rollback();
      else rewriteFence.commit();
      return result;
    } catch (error) {
      rewriteFence?.rollback();
      throw error;
    } finally {
      releaseSessionOperation();
    }
  };

  handle(IPC.invoke.sessionSearch, async (input) => {
    if (!host) {
      if (hostAgentTurn) return hostAgentTurn.searchSessions(input);
      throw new Error("host unavailable");
    }
    return searchSessionsAcrossSources(host, sidecar, input, hostAgentTurn?.searchSessions.bind(hostAgentTurn));
  });
  handle(IPC.invoke.sessionSearchContext, async (input) => {
    if (!host) throw new Error("host unavailable");
    return host.call("search.context", input);
  });
  handle(IPC.invoke.todosGet, async (input: { sessionId?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    if (typeof input.sessionId !== "string" || !input.sessionId.trim()) {
      throw Object.assign(new Error("sessionId is required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return host.call("todos.get", { sessionId: input.sessionId });
  });
  handle(IPC.invoke.sessionList, async () => {
    if (!host) {
      if (hostAgentTurn) return hostAgentTurn.listSessions();
      throw new Error("host unavailable");
    }
    const [projectPaths, result, { providers, defaults }] = await Promise.all([
      localNativeProjectPaths(host),
      host.call<{ sessions: RuntimeSession[] }>("session.list"),
      sessionCapabilityContext(),
    ]);
    const native = sidecar
      ? await sidecar
          .call<{ sessions: RuntimeSession[] }>("native.session.list", { projectPaths })
          .catch(() => ({ sessions: [] as RuntimeSession[] }))
      : { sessions: [] as RuntimeSession[] };
    return {
      ...result,
      runningSessionIds: [...activeTurns.keys()],
      sessions: [
        ...result.sessions.map((session) => ({
          ...enrichSession(session, providers, defaults),
          source: "desktop",
        })),
        ...native.sessions,
      ].sort((a, b) => updatedAtKey(b).localeCompare(updatedAtKey(a))),
    };
  });
  handle(
    IPC.invoke.sessionCreate,
    async (
      input: Parameters<NonNullable<typeof hostAgentTurn>["createSession"]>[0] = {},
    ) => {
    if (!host) {
      if (hostAgentTurn) return hostAgentTurn.createSession(input);
      throw new Error("host unavailable");
    }
    const capabilityPromise = sessionCapabilityContext();
    const res = await host.call<{ session?: (RuntimeSession & { id?: string }) | null }>(
      "session.create",
      input,
    );
    logger.app("session", "info", "session created", { sessionId: res.session?.id });
    if (!res.session) return res;
    const { providers, defaults } = await capabilityPromise;
    return { ...res, session: enrichSession(res.session, providers, defaults) };
  });
  handle(
    IPC.invoke.sessionFork,
    async (
      input: { sessionId?: string; title?: string; throughMessageId?: string } = {},
    ) => {
      const sessionId = String(input.sessionId ?? "").trim();
      if (sessionId.startsWith("native-pi:")) {
        // Native forks read the canonical JSONL and publish a new child file in
        // the sidecar; the Host and the Desktop queue are never involved.
        if (!sidecar) throw new Error("sidecar unavailable");
        const title = typeof input.title === "string" ? input.title.trim().replace(/\s+/g, " ").slice(0, 200) : "";
        const throughMessageId =
          typeof input.throughMessageId === "string" ? input.throughMessageId.trim() : "";
        if (throughMessageId.length > 256) {
          throw Object.assign(new Error("throughMessageId is too long"), {
            errorCode: ErrorCodes.INVALID_ARGUMENT,
          });
        }
        const result = await sidecar.call<{ session?: RuntimeSession | null }>(
          "native.session.fork",
          {
            id: sessionId,
            ...(title ? { title } : {}),
            ...(throughMessageId ? { throughMessageId } : {}),
          },
        );
        logger.app("session", "info", "native session forked", {
          sessionId: (result.session as { id?: string } | null)?.id,
          data: { sourceSessionId: sessionId },
        });
        return result;
      }
      if (!host) throw new Error("host unavailable");
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (activeTurns.has(sessionId) && !String(input.throughMessageId ?? "").trim()) {
        throw Object.assign(new Error("Cannot fork a running session"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      // Resolve enrichment before the mutation so a provider-list failure
      // cannot report a failed IPC after the child has already been committed.
      const { providers, defaults } = await sessionCapabilityContext();
      let result: { session?: RuntimeSession | null };
      try {
        result = await host.call("session.fork", {
          sessionId,
          title: String(input.title ?? "").trim() || undefined,
          throughMessageId:
            String(input.throughMessageId ?? "").trim() || undefined,
        });
      } catch (error) {
        if (errorCodeOf(error) === ErrorCodes.CONFLICT) {
          throw Object.assign(new Error("Cannot fork a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        throw error;
      }
      if (!result.session) return result;
      logger.app("session", "info", "session forked", {
        sessionId: (result.session as { id?: string }).id,
        data: { sourceSessionId: sessionId },
      });
      return {
        ...result,
        session: enrichSession(result.session, providers, defaults),
      };
    },
  );
  handle(
    IPC.invoke.sessionGet,
    async (
      input:
        | string
        | {
            id?: string;
            messageBefore?: number;
            messageAround?: string;
            messageLimit?: number;
            contentLimit?: number;
          },
    ) => {
      const request = typeof input === "string" ? { id: input } : input ?? {};
      const id = String(request.id ?? "").trim();
      if (!id) throw new Error("session id required");
      const window = {
        ...(typeof request.messageAround === "string" && request.messageAround.trim()
          ? { messageAround: request.messageAround }
          : {}),
        ...(Number.isInteger(request.messageBefore) && request.messageBefore! >= 0
          ? { messageBefore: request.messageBefore }
          : {}),
        ...(Number.isInteger(request.messageLimit) && request.messageLimit! > 0
          ? { messageLimit: request.messageLimit }
          : {}),
        ...(Number.isInteger(request.contentLimit) && request.contentLimit! > 0
          ? { contentLimit: request.contentLimit }
          : {}),
      };
      if (id.startsWith("native-pi:")) {
        if (!sidecar) throw new Error("sidecar unavailable");
        return sidecar.call("native.session.get", { id, ...window });
      }
      if (hostAgentTurn) {
        const detail = Object.keys(window).length ? hostAgentTurn.getSession(id, window) : hostAgentTurn.getSession(id);
        if (!host) return detail;
        const [result, { providers, defaults }] = await Promise.all([detail, sessionCapabilityContext()]);
        return result.session ? { ...result, session: enrichSession(result.session, providers, defaults) } : result;
      }
      if (!host) throw new Error("host unavailable");
      const [result, { providers, defaults }] = await Promise.all([
        host.call<{ session?: RuntimeSession | null }>("session.get", { id, ...window }),
        sessionCapabilityContext(),
      ]);
      return result.session
        ? { ...result, session: enrichSession(result.session, providers, defaults) }
        : result;
    },
  );
  handle(IPC.invoke.sessionCollaboration, async (input?: { sessionId?: unknown }) => {
    if (!host) throw new Error("host unavailable");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    rejectNativeMutation(sessionId, "collaboration");
    if (!sessionId || sessionId.length > 256) {
      throw Object.assign(new Error("sessionId must be a non-empty string of at most 256 characters"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return readSessionCollaboration(host, sidecar, sessionId);
  });
  handle(IPC.invoke.sessionOpen, async (rawSessionId: string) => {
    if (!host) throw new Error("host unavailable");
    const sessionId = String(rawSessionId ?? "").trim();
    if (!sessionId) throw new Error("session id required");
    if (sessionId.startsWith("native-pi:")) {
      if (!sidecar) throw new Error("sidecar unavailable");
      return sidecar.call("native.session.get", { id: sessionId, messageLimit: 1 });
    }
    const [result, { providers, defaults }] = await Promise.all([
      host.call<{ session?: RuntimeSession | null }>("session.get", {
        id: sessionId,
        messageLimit: 1,
      }),
      sessionCapabilityContext(),
    ]);
    if (!result.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return { ...result, session: enrichSession(result.session, providers, defaults) };
  });
  handle(IPC.invoke.sessionDelete, async (id: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error(`Native Pi sessions cannot be deleted from ${APP_NAME}`), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (hostAgentTurn) {
      const res = await persistenceOutbox.deleteSession(
        id,
        () => host,
        () => hostAgentTurn.deleteSession(id),
      );
      forgetTranscriptRewriteHistory(id);
      sessionProjects.delete(id);
      logger.app("session", "info", "session deleted", { sessionId: id });
      return res;
    }
    if (!host) throw new Error("host unavailable");
    const currentHost = host;
    const res = await persistenceOutbox.deleteSession(
      id,
      () => currentHost,
      () => currentHost.call("session.delete", { id }),
    );
    forgetTranscriptRewriteHistory(id);
    // Drop the session's pi-agent so a later session with the same id (or a
    // stale runtime) can't answer with this session's context.
    if (sidecar) {
      sidecar.clearProjectInstructionRoot(id);
      sidecar.clearVendorAuthBindings(id);
      await sidecar
        .call("agent.disposeSession", { sessionId: id })
        .catch(() => undefined);
    }
    sessionProjects.delete(id);
    logger.app("session", "info", "session deleted", { sessionId: id });
    return res;
  });
  handle(IPC.invoke.sessionRename, async (id: string, title: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi session rename is not supported"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (hostAgentTurn) return hostAgentTurn.renameSession(id, title);
    if (!host) throw new Error("host unavailable");
    return host.call("session.rename", { id, title });
  });
  handle(IPC.invoke.sessionDeriveTitle, async (id: string, title: string) => {
    if (id.startsWith("native-pi:")) {
      throw Object.assign(new Error("Native Pi session title derivation is not supported"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!host) throw new Error("host unavailable");
    return host.call("session.deriveTitle", { id, title });
  });
  handle(
    IPC.invoke.sessionMoveProject,
    async (input: { sessionId?: string; projectPath?: string } = {}) => {
      const sessionId = String(input.sessionId ?? "").trim();
      rejectNativeMutation(sessionId, "project move");
      const projectPath = String(input.projectPath ?? "").trim();
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (!projectPath) {
        throw Object.assign(new Error("projectPath required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (hostAgentTurn) {
        if (activeTurns.has(sessionId)) {
          throw Object.assign(new Error("Cannot move a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        const result = await hostAgentTurn.moveSessionProject({ sessionId, projectPath });
        sessionProjects.set(sessionId, projectPath);
        logger.app("session", "info", "session project moved", {
          sessionId,
          data: { projectPath },
        });
        return result;
      }
      if (!host) throw new Error("host unavailable");
      const releaseSessionOperation = await acquireSessionOperation(sessionId);
      try {
      if (activeTurns.has(sessionId)) {
        throw Object.assign(new Error("Cannot move a running session"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      let result: { session?: (RuntimeSession & { projectPath?: string | null }) | null };
      try {
        result = await host.call("session.moveProject", { sessionId, projectPath });
      } catch (error) {
        // The durable running-turn guard can still reject a session whose turn
        // began between the check above and the host call.
        if (errorCodeOf(error) === ErrorCodes.CONFLICT) {
          throw Object.assign(new Error("Cannot move a running session"), {
            errorCode: ErrorCodes.AGENT_BUSY,
          });
        }
        throw error;
      }
      if (!result.session) return result;
      const movedProjectPath = result.session.projectPath?.trim() || null;
      sessionProjects.set(sessionId, movedProjectPath);
      // The live pi-agent caches the project instruction root and vendor auth
      // bindings. Drop it after a successful move so the next turn is rebuilt
      // from the moved session's own project instead of the previous one.
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(sessionId);
        sidecar.clearVendorAuthBindings(sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId })
          .catch(() => undefined);
        if (movedProjectPath) {
          sidecar.setProjectInstructionRoot(sessionId, movedProjectPath);
        }
      }
      const { providers, defaults } = await sessionCapabilityContext();
      logger.app("session", "info", "session project moved", {
        sessionId,
        data: { projectPath: movedProjectPath },
      });
      return {
        ...result,
        session: enrichSession(result.session, providers, defaults),
      };
      } finally {
        releaseSessionOperation();
      }
    },
  );
  handle(
    IPC.invoke.sessionReplaceMessages,
    async (input: { sessionId: string; messages: unknown[] }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      if (!sessionId) throw new Error("sessionId required");
      const currentHost = host;
      return runTranscriptRewrite(
        sessionId,
        "transcript replacement",
        currentHost,
        () =>
          currentHost.call("session.replaceMessages", {
            sessionId,
            messages: input.messages ?? [],
          }),
      );
    },
  );
  handle(
    IPC.invoke.sessionDeleteMessage,
    async (input: { sessionId: string; messageId: string }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      if (!sessionId) throw new Error("sessionId required");
      const currentHost = host;
      return runTranscriptRewrite(
        sessionId,
        "message deletion",
        currentHost,
        () => currentHost.call<{ deleted: boolean }>("session.deleteMessage", {
          sessionId,
          messageId: String(input?.messageId || ""),
        }),
        { strictDrain: true, didRewrite: (result) => result.deleted },
      );
    },
  );
  handle(
    IPC.invoke.sessionRetractPendingPrompt,
    async (input: { sessionId: string; userMessageId: string; turnId?: string }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      if (!sessionId) throw new Error("sessionId required");
      const currentHost = host;
      return runTranscriptRewrite(
        sessionId,
        "pending prompt retraction",
        currentHost,
        () => currentHost.call<{ retracted: boolean }>("session.retractPendingPrompt", {
          sessionId,
          userMessageId: String(input?.userMessageId || ""),
          ...(input?.turnId === undefined ? {} : { turnId: input.turnId }),
        }),
        { strictDrain: true, didRewrite: (result) => result.retracted },
      );
    },
  );
  handle(
    IPC.invoke.sessionSaveRevision,
    async (input: {
      sessionId: string;
      rootUserId: string;
      messages: unknown[];
      makeActive?: boolean;
    }) => {
      if (!host) throw new Error("host unavailable");
      rejectNativeMutation(input?.sessionId, "revision save");
      return host.call("session.saveRevision", {
        sessionId: String(input?.sessionId || ""),
        rootUserId: String(input?.rootUserId || ""),
        messages: input?.messages ?? [],
        makeActive: input?.makeActive === true,
      });
    },
  );
  handle(
    IPC.invoke.sessionListRevisions,
    async (input: { sessionId: string; rootUserId: string }) => {
      if (!host) throw new Error("host unavailable");
      rejectNativeMutation(input?.sessionId, "revision listing");
      return host.call("session.listRevisions", {
        sessionId: String(input?.sessionId || ""),
        rootUserId: String(input?.rootUserId || ""),
      });
    },
  );
  handle(
    IPC.invoke.sessionActivateRevision,
    async (input: {
      sessionId: string;
      rootUserId: string;
      revisionIndex: number;
      prefix?: unknown[];
      requireCanonicalPrefix?: boolean;
    }) => {
      if (!host) throw new Error("host unavailable");
      const sessionId = String(input?.sessionId || "");
      if (!sessionId) throw new Error("sessionId required");
      const currentHost = host;
      return runTranscriptRewrite(
        sessionId,
        "revision activation",
        currentHost,
        () =>
          currentHost.call("session.activateRevision", {
            sessionId,
            rootUserId: String(input?.rootUserId || ""),
            revisionIndex: Number(input?.revisionIndex || 0),
            ...(input?.requireCanonicalPrefix === true
              ? { requireCanonicalPrefix: true }
              : { prefix: input?.prefix ?? [] }),
          }),
        { strictDrain: input?.requireCanonicalPrefix === true },
      );
    },
  );
  handle(IPC.invoke.sessionGetScratchPath, async (input: { sessionId: string }) => {
    rejectNativeMutation(input?.sessionId, "scratch access");
    if (!host) throw new Error("host unavailable");
    return host.call<{ path: string }>("session.getScratchPath", {
      sessionId: String(input?.sessionId || ""),
    });
  });
  handle(IPC.invoke.sessionOpenScratchPath, async (input: { sessionId: string }) => {
    rejectNativeMutation(input?.sessionId, "scratch access");
    if (!host) throw new Error("host unavailable");
    const sessionId = String(input?.sessionId || "").trim();
    const result = await host.call<{ path: string }>("session.getScratchPath", {
      sessionId,
    });
    const scratchPath = resolve(String(result?.path ?? ""));
    const scratchRoot = resolve(join(dataDir, "scratch"));
    const rel = relative(scratchRoot, scratchPath);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw Object.assign(new Error("invalid session id"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    mkdirSync(scratchPath, { recursive: true });
    const openError = await shell.openPath(stripWinLongPrefix(scratchPath));
    if (openError) throw new Error(openError);
    return { ok: true, path: scratchPath };
  });
  handle(
    IPC.invoke.sessionConfigure,
    async (
      id: string,
      config: {
        mode: Mode;
        providerId?: string;
        modelId?: string;
        thinkingLevel?: SessionThinkingLevel;
        permissionMode?: "inherit" | "ask" | "accept-edits" | "auto";
        fastMode?: boolean;
      },
    ) => {
      rejectNativeMutation(id, "configuration");
      if (!host) throw new Error("host unavailable");
      const result = await host.call<{ session?: RuntimeSession | null }>(
        "session.configure",
        { id, ...config },
      );
      if (!result.session) return result;
      const { providers, defaults } = await sessionCapabilityContext();
      const session = enrichSession(result.session, providers, defaults);
      if (
        config.providerId !== undefined ||
        config.modelId !== undefined ||
        config.thinkingLevel !== undefined
      ) {
        const modelKey =
          session.providerId && session.modelId
            ? `${session.providerId}/${session.modelId}`
            : null;
        plugins.broadcastEvent("session:modelChanged", [
          {
            sessionId: id,
            modelKey,
            thinkingLevel: session.thinkingLevel,
          },
        ]);
      }
      return { ...result, session };
    },
  );
}
