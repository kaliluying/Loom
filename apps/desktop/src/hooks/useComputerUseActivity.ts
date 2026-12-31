import {
  COMPUTER_USE_ACTIVITY_DWELL_MS,
  type ComputerUseActivity,
} from "@loom/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ComputerUseClient, computerUseApi } from "../lib/computer-use-api";

export type ComputerUseActivityMap = Readonly<Record<string, ComputerUseActivity>>;

export type ComputerUseSessionEntry = {
  activity: ComputerUseActivity;
  activeToolCallIds: ReadonlySet<string>;
  legacyActiveCount: number;
  dwelling: boolean;
};

export type ComputerUseSessionMap = Readonly<Record<string, ComputerUseSessionEntry>>;

function isEntryInFlight(entry: ComputerUseSessionEntry): boolean {
  return entry.activeToolCallIds.size > 0 || entry.legacyActiveCount > 0;
}

/**
 * Pure reducer tracking per-session active toolCallIds and dwell state so:
 * - concurrent/rapid calls share reference counting;
 * - idle updates from session B never hide session A;
 * - finishing the last call enters a dwell phase instead of vanishing in ~60ms;
 * - explicit abort removes the session immediately.
 */
export function reduceComputerUseSessionState(
  state: ComputerUseSessionMap,
  event: ComputerUseActivity,
): ComputerUseSessionMap {
  if (!event.sessionId) return state;
  const existing = state[event.sessionId];

  if (event.active) {
    const nextIds = new Set(existing?.activeToolCallIds);
    let nextLegacy = existing?.legacyActiveCount ?? 0;
    if (event.toolCallId) {
      nextIds.add(event.toolCallId);
    } else {
      nextLegacy += 1;
    }
    const mergedActivity: ComputerUseActivity = {
      ...event,
      active: true,
      appName: event.appName || existing?.activity.appName,
      bundleId: event.bundleId || existing?.activity.bundleId,
    };
    return {
      ...state,
      [event.sessionId]: {
        activity: mergedActivity,
        activeToolCallIds: nextIds,
        legacyActiveCount: nextLegacy,
        dwelling: false,
      },
    };
  }

  if (!existing) return state;
  if (event.aborted === true) {
    const next = { ...state };
    delete next[event.sessionId];
    return next;
  }

  const nextIds = new Set(existing.activeToolCallIds);
  let nextLegacy = existing.legacyActiveCount;
  if (event.toolCallId) {
    nextIds.delete(event.toolCallId);
  } else if (nextLegacy > 0) {
    nextLegacy -= 1;
  } else {
    nextIds.clear();
  }

  const nextEntry: ComputerUseSessionEntry = {
    activity: {
      ...existing.activity,
      ...(event.appName ? { appName: event.appName } : {}),
      ...(event.bundleId ? { bundleId: event.bundleId } : {}),
      ...(event.phase ? { phase: event.phase } : {}),
      ...(event.toolName ? { toolName: event.toolName } : {}),
      ...(event.hudActive !== undefined ? { hudActive: event.hudActive } : {}),
      active: true,
    },
    activeToolCallIds: nextIds,
    legacyActiveCount: nextLegacy,
    dwelling: nextIds.size === 0 && nextLegacy === 0,
  };
  return {
    ...state,
    [event.sessionId]: nextEntry,
  };
}

/**
 * Pure reducer keeping Computer Use activity isolated per session so an idle
 * update from session B never hides an active control session A.
 */
export function reduceComputerUseActivity(
  state: ComputerUseActivityMap,
  event: ComputerUseActivity,
): ComputerUseActivityMap {
  if (!event.sessionId) return state;
  if (!event.active) {
    if (!(event.sessionId in state)) return state;
    const next = { ...state };
    delete next[event.sessionId];
    return next;
  }
  return {
    ...state,
    [event.sessionId]: event,
  };
}

/** Remove a session entry immediately (used on abort or dwell expiry). */
export function removeComputerUseSession(
  state: ComputerUseSessionMap,
  sessionId: string,
): ComputerUseSessionMap {
  if (!(sessionId in state)) return state;
  const next = { ...state };
  delete next[sessionId];
  return next;
}

/**
 * Pick the active activity to display: prefer the currently viewed session,
 * otherwise fall back to the most recently started active session so the user
 * can always abort background computer control regardless of active tab.
 */
export function selectActiveComputerUseActivity(
  state: ComputerUseActivityMap,
  activeSessionId?: string | null,
): ComputerUseActivity | null {
  if (activeSessionId && state[activeSessionId]?.active) {
    return state[activeSessionId];
  }
  const activeEntries = Object.values(state).filter((entry) => entry.active);
  if (activeEntries.length === 0) return null;
  activeEntries.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return activeEntries[0] ?? null;
}

export function selectActiveComputerUseSessionActivity(
  state: ComputerUseSessionMap,
  activeSessionId?: string | null,
): ComputerUseActivity | null {
  const projected: Record<string, ComputerUseActivity> = {};
  for (const [sessionId, entry] of Object.entries(state)) {
    if (entry.activity.active) {
      projected[sessionId] = entry.activity;
    }
  }
  return selectActiveComputerUseActivity(projected, activeSessionId);
}

export type UseComputerUseActivityOptions = {
  dwellMs?: number;
};

export function useComputerUseActivity(
  activeSessionId?: string | null,
  client: Pick<ComputerUseClient, "onActivity" | "abortActive"> = computerUseApi,
  options: UseComputerUseActivityOptions = {},
) {
  const dwellMs = options.dwellMs ?? COMPUTER_USE_ACTIVITY_DWELL_MS;
  const [bySession, setBySession] = useState<ComputerUseSessionMap>({});
  const [abortingSessionId, setAbortingSessionId] = useState<string | null>(null);
  const [abortError, setAbortError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const stateRef = useRef<ComputerUseSessionMap>({});
  const dwellTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const clearDwellTimer = useCallback((sessionId: string) => {
    const existing = dwellTimersRef.current.get(sessionId);
    if (existing !== undefined) {
      clearTimeout(existing);
      dwellTimersRef.current.delete(sessionId);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = client.onActivity((event) => {
      if (!mountedRef.current) return;
      setAbortError(null);
      const next = reduceComputerUseSessionState(stateRef.current, event);
      stateRef.current = next;
      setBySession(next);

      if (event.active) {
        clearDwellTimer(event.sessionId);
        return;
      }

      if (event.aborted === true) {
        clearDwellTimer(event.sessionId);
        setAbortingSessionId((current) => (current === event.sessionId ? null : current));
        return;
      }

      const entry = next[event.sessionId];
      if (!entry) {
        clearDwellTimer(event.sessionId);
        setAbortingSessionId((current) => (current === event.sessionId ? null : current));
        return;
      }

      if (!isEntryInFlight(entry) && entry.dwelling) {
        clearDwellTimer(event.sessionId);
        const timer = setTimeout(() => {
          dwellTimersRef.current.delete(event.sessionId);
          if (!mountedRef.current) return;
          const currentEntry = stateRef.current[event.sessionId];
          if (!currentEntry || isEntryInFlight(currentEntry)) return;
          const cleared = removeComputerUseSession(stateRef.current, event.sessionId);
          stateRef.current = cleared;
          setBySession(cleared);
          setAbortingSessionId((current) => (current === event.sessionId ? null : current));
        }, dwellMs);
        dwellTimersRef.current.set(event.sessionId, timer);
      }
    });
    return () => {
      mountedRef.current = false;
      for (const timer of dwellTimersRef.current.values()) {
        clearTimeout(timer);
      }
      dwellTimersRef.current.clear();
      unsubscribe();
    };
  }, [clearDwellTimer, client, dwellMs]);

  const activity = selectActiveComputerUseSessionActivity(bySession, activeSessionId);

  const abortActive = useCallback(async () => {
    if (!activity || abortingSessionId === activity.sessionId) return;
    const targetSessionId = activity.sessionId;
    setAbortingSessionId(targetSessionId);
    setAbortError(null);
    try {
      await client.abortActive({ sessionId: targetSessionId });
      if (!mountedRef.current) return;
      clearDwellTimer(targetSessionId);
      const cleared = removeComputerUseSession(stateRef.current, targetSessionId);
      stateRef.current = cleared;
      setBySession(cleared);
    } catch (error) {
      if (!mountedRef.current) return;
      setAbortError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current) {
        setAbortingSessionId((current) => (current === targetSessionId ? null : current));
      }
    }
  }, [activity, abortingSessionId, clearDwellTimer, client]);

  return {
    activity,
    aborting: activity !== null && abortingSessionId === activity.sessionId,
    abortError,
    abortActive,
  };
}
