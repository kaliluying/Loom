import { useCallback, useEffect, useRef, useState } from "react";
import type { ComputerUseActivity } from "@loom/shared";
import { computerUseApi, type ComputerUseClient } from "../lib/computer-use-api";

export type ComputerUseActivityMap = Readonly<Record<string, ComputerUseActivity>>;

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

export function useComputerUseActivity(
  activeSessionId?: string | null,
  client: Pick<ComputerUseClient, "onActivity" | "abortActive"> = computerUseApi,
) {
  const [bySession, setBySession] = useState<ComputerUseActivityMap>({});
  const [abortingSessionId, setAbortingSessionId] = useState<string | null>(null);
  const [abortError, setAbortError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = client.onActivity((event) => {
      if (!mountedRef.current) return;
      setAbortError(null);
      setBySession((current) => reduceComputerUseActivity(current, event));
      if (!event.active) {
        setAbortingSessionId((current) => (current === event.sessionId ? null : current));
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [client]);

  const activity = selectActiveComputerUseActivity(bySession, activeSessionId);

  const abortActive = useCallback(async () => {
    if (!activity || abortingSessionId === activity.sessionId) return;
    const targetSessionId = activity.sessionId;
    setAbortingSessionId(targetSessionId);
    setAbortError(null);
    try {
      await client.abortActive({ sessionId: targetSessionId });
      if (!mountedRef.current) return;
      setBySession((current) =>
        reduceComputerUseActivity(current, {
          active: false,
          sessionId: targetSessionId,
        }),
      );
    } catch (error) {
      if (!mountedRef.current) return;
      setAbortError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current) {
        setAbortingSessionId((current) => (current === targetSessionId ? null : current));
      }
    }
  }, [activity, abortingSessionId, client]);

  return {
    activity,
    aborting: activity !== null && abortingSessionId === activity.sessionId,
    abortError,
    abortActive,
  };
}
