/** Replace one session's queue. An empty queue removes the session key. */
export function replaceSessionQueue<T>(
  queues: Record<string, T[]>,
  sessionId: string,
  queue: T[],
): Record<string, T[]> {
  const next = { ...queues };
  if (queue.length === 0) delete next[sessionId];
  else next[sessionId] = queue;
  return next;
}
