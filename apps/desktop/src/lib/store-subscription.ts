/** Add a listener and return the unsubscribe used by useSyncExternalStore. */
export function subscribeStore(listeners: Set<() => void>, listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
