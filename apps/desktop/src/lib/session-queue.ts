/** The item a session is currently waiting on. */
export function sessionQueueHead<T>(queues: Record<string, readonly T[]>, sessionId?: string): T | undefined {
  return sessionId ? queues[sessionId]?.[0] : undefined;
}

/** Items still waiting behind the current one. */
export function sessionQueueWaiting<T>(queues: Record<string, readonly T[]>, sessionId?: string): number {
  return Math.max(0, (sessionId ? (queues[sessionId]?.length ?? 0) : 0) - 1);
}

/** Drop a session's queue. Missing sessions stay untouched. */
export function clearSessionQueue<T>(queues: Record<string, T[]>, sessionId: string): Record<string, T[]> {
  if (!queues[sessionId]) return queues;
  const next = { ...queues };
  delete next[sessionId];
  return next;
}

/** Drop entries whose field equals the value. An unchanged queue is returned as given. */
export function removeSessionQueueEntry<T>(
  queues: Record<string, T[]>,
  sessionId: string,
  field: keyof T,
  value: unknown,
): Record<string, T[]> {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const remaining = queue.filter((entry) => entry[field] !== value);
  return remaining.length === queue.length ? queues : replaceSessionQueue(queues, sessionId, remaining);
}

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
