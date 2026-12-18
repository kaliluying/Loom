import { historyContext, historyUsage } from "./history-queries.js";
import { historyRevision, truncateHistory } from "./history-revisions.js";
import type { HostControlModule } from "./rpc-registry.js";
import { deleteHistoryMessage, deriveHistoryTitle, forkHistory, importHistory, requiredHistoryString, rewriteHistoryLocked, validateHistoryMessages } from "./session-history.js";

export const registerHistoryModule: HostControlModule = (registry, { store }) => {
  registry.registerDesktopMethod("session.import", (params) => importHistory(store, params));
  registry.registerDesktopMethod("session.fork", (params) => forkHistory(store, params));
  registry.registerDesktopMethod("session.replaceMessages", (params) => {
    const sessionId = requiredHistoryString(params, "sessionId");
    const messages = validateHistoryMessages(params.messages);
    return store.withImmediateTransaction(() => { rewriteHistoryLocked(store, sessionId, messages); return { ok: true }; });
  });
  registry.registerDesktopMethod("session.deleteMessage", (params) => deleteHistoryMessage(store, params, false));
  registry.registerDesktopMethod("session.retractPendingPrompt", (params) => deleteHistoryMessage(store, params, true));
  registry.registerDesktopMethod("session.truncateFrom", (params) => truncateHistory(store, params));
  registry.registerDesktopMethod("session.deriveTitle", (params) => deriveHistoryTitle(store, params));
  for (const method of ["session.saveRevision", "session.saveActiveRevision", "session.listRevisions", "session.activateRevision"]) {
    registry.registerDesktopMethod(method, (params) => historyRevision(store, method, params));
  }
  registry.registerDesktopMethod("search.context", (params) => historyContext(store, params));
  registry.registerDesktopMethod("stats.getTokenUsageHistory", (params) => historyUsage(store, params));
};
