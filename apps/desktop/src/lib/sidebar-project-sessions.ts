import type { SessionSummary } from "@loom/shared";

export function groupProjectWorkers(sessions: SessionSummary[]) {
  const parentIds = new Set(sessions.filter((session) => !session.createdBySessionId).map((session) => session.id));
  const parents: SessionSummary[] = [];
  const workers = new Map<string, SessionSummary[]>();
  for (const session of sessions) {
    const parentId = session.createdBySessionId;
    if (!parentId || !parentIds.has(parentId)) {
      parents.push(session);
      continue;
    }
    const children = workers.get(parentId) ?? [];
    children.push(session);
    workers.set(parentId, children);
  }
  return { parents, workers };
}

export const DEFAULT_VISIBLE_PROJECT_SESSION_COUNT = 10;

export function groupedProjectWorkerIds<T extends { id: string; createdBySessionId?: string }>(
  entries: Iterable<{ sessions: readonly T[] }>,
  pinnedIds: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    const history = entry.sessions.filter((session) => !pinnedIds.has(session.id));
    const parents = new Set(history.filter((session) => !session.createdBySessionId).map((session) => session.id));
    for (const session of history) {
      if (session.createdBySessionId && parents.has(session.createdBySessionId)) ids.add(session.id);
    }
  }
  return ids;
}

export function updateProjectSessionExpansion(
  expandedByProject: Record<string, boolean>,
  projectKey: string,
  expanded: boolean,
): Record<string, boolean> {
  if (expanded) return { ...expandedByProject, [projectKey]: true };

  const next = { ...expandedByProject };
  delete next[projectKey];
  return next;
}

export function getVisibleProjectSessions<T>(
  sessions: T[],
  expanded: boolean,
): { visibleSessions: T[]; hiddenCount: number } {
  const visibleSessions = expanded
    ? sessions
    : sessions.slice(0, DEFAULT_VISIBLE_PROJECT_SESSION_COUNT);

  return {
    visibleSessions,
    hiddenCount: sessions.length - visibleSessions.length,
  };
}
