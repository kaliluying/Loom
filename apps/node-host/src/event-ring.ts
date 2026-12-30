import type { StoredHostEvent } from "./store.js";

export const DEFAULT_RING_CAPACITY = 512;
export const DEFAULT_SUBSCRIBER_QUEUE_CAPACITY = 512;
export const DEFAULT_MAX_IDLE_RINGS = 128;

export function isCriticalHostEvent(event: Pick<StoredHostEvent, "type" | "terminal">): boolean {
  return (
    event.terminal ||
    event.type.startsWith("permission.") ||
    event.type.includes(".permission")
  );
}

export type EventSubscriptionOptions = {
  maxQueueSize?: number;
};

/**
 * Bounded per-subscriber push queue driven directly by store commit hooks.
 *
 * Per ADR 0343, non-critical high-frequency events are bounded and shed oldest-first
 * under backpressure (flagging overflow for Snapshot resync), while critical terminal
 * and permission events are never dropped.
 */
export class EventPushSubscription {
  private readonly maxQueueSize: number;
  private readonly onDispose: () => void;
  private queue: StoredHostEvent[] = [];
  private nonCriticalCount = 0;
  private dropped = 0;
  private overflowed = false;
  private closed = false;
  private waiterResolve: ((available: boolean) => void) | null = null;

  constructor(maxQueueSize: number, onDispose: () => void) {
    this.maxQueueSize = Math.max(1, Math.floor(maxQueueSize));
    this.onDispose = onDispose;
  }

  push(event: StoredHostEvent): void {
    if (this.closed) return;
    const critical = isCriticalHostEvent(event);

    if (critical) {
      if (this.nonCriticalCount >= this.maxQueueSize) {
        this.evictOldestNonCritical();
        this.overflowed = true;
      }
      this.queue.push(event);
    } else if (this.nonCriticalCount < this.maxQueueSize) {
      this.queue.push(event);
      this.nonCriticalCount += 1;
    } else {
      this.evictOldestNonCritical();
      this.queue.push(event);
      this.nonCriticalCount += 1;
      this.overflowed = true;
    }

    this.wake(true);
  }

  private evictOldestNonCritical(): void {
    const index = this.queue.findIndex((item) => !isCriticalHostEvent(item));
    if (index === -1) return;
    this.queue.splice(index, 1);
    this.nonCriticalCount = Math.max(0, this.nonCriticalCount - 1);
    this.dropped += 1;
  }

  drain(): StoredHostEvent[] {
    if (this.queue.length === 0) return [];
    const batch = this.queue;
    this.queue = [];
    this.nonCriticalCount = 0;
    return batch;
  }

  drainCritical(): StoredHostEvent[] {
    if (this.queue.length === 0) return [];
    const critical = this.queue.filter((item) => isCriticalHostEvent(item));
    this.queue = [];
    this.nonCriticalCount = 0;
    return critical;
  }

  hasPending(): boolean {
    return this.queue.length > 0;
  }

  isOverflowed(): boolean {
    return this.overflowed;
  }

  droppedCount(): number {
    return this.dropped;
  }

  isClosed(): boolean {
    return this.closed;
  }

  waitForEvent(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.queue.length > 0 || this.overflowed) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      this.waiterResolve = resolve;
    });
  }

  private wake(available: boolean): void {
    const resolve = this.waiterResolve;
    if (!resolve) return;
    this.waiterResolve = null;
    resolve(available);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onDispose();
    this.wake(false);
  }
}

class SessionEventRing {
  private readonly capacity: number;
  private buffer: StoredHostEvent[] = [];
  private readonly subscribers = new Set<EventPushSubscription>();
  private readonly listeners = new Set<() => void>();

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  publish(event: StoredHostEvent): void {
    this.buffer.push(event);
    if (this.buffer.length > this.capacity) {
      const overflow = this.buffer.length - this.capacity;
      this.buffer.splice(0, overflow);
    }
    for (const sub of [...this.subscribers]) {
      sub.push(event);
    }
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  addSubscriber(sub: EventPushSubscription): void {
    this.subscribers.add(sub);
  }

  removeSubscriber(sub: EventPushSubscription): void {
    this.subscribers.delete(sub);
  }

  addListener(listener: () => void): void {
    this.listeners.add(listener);
  }

  removeListener(listener: () => void): void {
    this.listeners.delete(listener);
  }

  listenerCount(): number {
    return this.subscribers.size + this.listeners.size;
  }

  recentEvents(): StoredHostEvent[] {
    return this.buffer.slice();
  }

  isEmpty(): boolean {
    return this.subscribers.size === 0 && this.listeners.size === 0;
  }

  closeAll(): void {
    for (const sub of [...this.subscribers]) {
      sub.close();
    }
    this.subscribers.clear();
    this.listeners.clear();
    this.buffer = [];
  }
}

/**
 * In-memory per-session bounded ring buffer and push fanout hub populated strictly
 * from committed SQLite transactions.
 */
export class HostEventBus {
  private readonly ringCapacity: number;
  private readonly maxIdleRings: number;
  private readonly sessions = new Map<string, SessionEventRing>();
  /** LRU order of sessionIds whose ring currently has zero subscribers/listeners. */
  private readonly idleOrder = new Set<string>();

  constructor(
    ringCapacity = DEFAULT_RING_CAPACITY,
    maxIdleRings = DEFAULT_MAX_IDLE_RINGS,
  ) {
    this.ringCapacity = Math.max(1, Math.floor(ringCapacity));
    this.maxIdleRings = Math.max(0, Math.floor(maxIdleRings));
  }

  private touchIdle(sessionId: string): void {
    this.idleOrder.delete(sessionId);
    this.idleOrder.add(sessionId);
    while (this.idleOrder.size > this.maxIdleRings) {
      const oldest = this.idleOrder.values().next().value;
      if (oldest === undefined) break;
      this.idleOrder.delete(oldest);
      const ring = this.sessions.get(oldest);
      if (ring?.isEmpty()) {
        this.sessions.delete(oldest);
      }
    }
  }

  private getOrCreateRing(sessionId: string): SessionEventRing {
    let ring = this.sessions.get(sessionId);
    if (!ring) {
      ring = new SessionEventRing(this.ringCapacity);
      this.sessions.set(sessionId, ring);
    }
    return ring;
  }

  publish(events: readonly StoredHostEvent[]): void {
    for (const event of events) {
      const ring = this.getOrCreateRing(event.sessionId);
      ring.publish(event);
      if (ring.isEmpty()) {
        this.touchIdle(event.sessionId);
      }
    }
  }

  openSubscription(
    sessionId: string,
    options: EventSubscriptionOptions = {},
  ): EventPushSubscription {
    const ring = this.getOrCreateRing(sessionId);
    this.idleOrder.delete(sessionId);
    const sub = new EventPushSubscription(
      options.maxQueueSize ?? DEFAULT_SUBSCRIBER_QUEUE_CAPACITY,
      () => {
        ring.removeSubscriber(sub);
        if (ring.isEmpty() && this.sessions.get(sessionId) === ring) {
          this.idleOrder.delete(sessionId);
          this.sessions.delete(sessionId);
        }
      },
    );
    ring.addSubscriber(sub);
    return sub;
  }

  subscribeWake(sessionId: string, listener: () => void): () => void {
    const ring = this.getOrCreateRing(sessionId);
    this.idleOrder.delete(sessionId);
    ring.addListener(listener);
    return () => {
      ring.removeListener(listener);
      if (ring.isEmpty() && this.sessions.get(sessionId) === ring) {
        this.idleOrder.delete(sessionId);
        this.sessions.delete(sessionId);
      }
    };
  }

  listenerCount(sessionId?: string): number {
    if (sessionId !== undefined) {
      return this.sessions.get(sessionId)?.listenerCount() ?? 0;
    }
    let total = 0;
    for (const ring of this.sessions.values()) {
      total += ring.listenerCount();
    }
    return total;
  }

  recentEvents(sessionId: string): StoredHostEvent[] {
    const ring = this.sessions.get(sessionId);
    if (!ring) return [];
    if (ring.isEmpty()) {
      this.touchIdle(sessionId);
    }
    return ring.recentEvents();
  }

  clear(): void {
    for (const ring of [...this.sessions.values()]) {
      ring.closeAll();
    }
    this.sessions.clear();
    this.idleOrder.clear();
  }
}
