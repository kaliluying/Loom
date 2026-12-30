import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  DEFAULT_VIRTUAL_ITEM_HEIGHT,
  TranscriptHeightCache,
  VIRTUAL_OVERSCAN_PX,
  computeScrollAnchorAdjustment,
  computeVirtualWindow,
  findVirtualKeyOffset,
  isVirtualizationActive,
} from "../../../../lib/transcript-virtualizer";

export type TranscriptVirtualWindow = {
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  measureRef: (key: string) => (el: HTMLElement | null) => void;
};

type UseTranscriptVirtualizerOptions = {
  sessionId: string | undefined;
  scrollRef: RefObject<HTMLDivElement | null>;
  keys: readonly string[];
  paneVisible: boolean;
  searchTargetKey?: string | null;
  enabled?: boolean;
  overscanPx?: number;
  defaultHeight?: number;
};

function readNodeHeight(el: HTMLElement): number {
  const rectHeight = el.getBoundingClientRect().height;
  return rectHeight > 0 ? rectHeight : el.offsetHeight;
}

/**
 * Window-virtualizes history entries inside the transcript scroller using a
 * ResizeObserver-backed height cache. Returns `undefined` when the history is
 * below the virtualization threshold so short transcripts render directly.
 */
export function useTranscriptVirtualizer({
  sessionId,
  scrollRef,
  keys,
  paneVisible,
  searchTargetKey = null,
  enabled = true,
  overscanPx = VIRTUAL_OVERSCAN_PX,
  defaultHeight = DEFAULT_VIRTUAL_ITEM_HEIGHT,
}: UseTranscriptVirtualizerOptions): TranscriptVirtualWindow | undefined {
  const active = enabled && isVirtualizationActive(keys.length);
  const cacheRef = useRef<TranscriptHeightCache>(new TranscriptHeightCache());
  const sessionRef = useRef(sessionId);

  const keysRef = useRef(keys);
  keysRef.current = keys;
  const keyIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < keys.length; i += 1) {
      map.set(keys[i], i);
    }
    return map;
  }, [keys]);
  const keyIndexRef = useRef<Map<string, number>>(keyIndexMap);
  keyIndexRef.current = keyIndexMap;

  const observedElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const elementKeysRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const observerRef = useRef<ResizeObserver | null>(null);
  const refCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(
    new Map(),
  );
  const firstVisibleIndexRef = useRef(0);
  const scrollFrameRef = useRef(0);
  const measureFrameRef = useRef(0);
  const pendingAnchorDeltaRef = useRef(0);

  const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>(
    () => ({ scrollTop: 0, height: 800 }),
  );
  const [measureVersion, setMeasureVersion] = useState(0);

  // Reset cached measurements, observers, pending anchor deltas, and rAFs on session switch.
  useLayoutEffect(() => {
    if (sessionRef.current === sessionId) return;
    sessionRef.current = sessionId;
    if (measureFrameRef.current !== 0) {
      cancelAnimationFrame(measureFrameRef.current);
      measureFrameRef.current = 0;
    }
    if (scrollFrameRef.current !== 0) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = 0;
    }
    pendingAnchorDeltaRef.current = 0;
    cacheRef.current.clear();
    const observer = observerRef.current;
    if (observer) {
      for (const el of observedElementsRef.current.values()) {
        observer.unobserve(el);
      }
    }
    observedElementsRef.current.clear();
    refCallbacksRef.current.clear();
    firstVisibleIndexRef.current = 0;
    setMeasureVersion((v) => v + 1);
  }, [sessionId]);

  const scheduleMeasureFlush = useCallback(() => {
    if (measureFrameRef.current !== 0) return;
    measureFrameRef.current = requestAnimationFrame(() => {
      measureFrameRef.current = 0;
      const delta = pendingAnchorDeltaRef.current;
      pendingAnchorDeltaRef.current = 0;
      if (delta !== 0) {
        const scroller = scrollRef.current;
        if (scroller) scroller.scrollTop += delta;
      }
      setMeasureVersion((v) => v + 1);
    });
  }, [scrollRef]);

  const applyMeasurement = useCallback(
    (key: string, nextHeight: number) => {
      const previousHeight = cacheRef.current.get(key) ?? defaultHeight;
      if (!cacheRef.current.set(key, nextHeight)) return;
      const itemIndex = keyIndexRef.current.get(key);
      if (itemIndex !== undefined) {
        pendingAnchorDeltaRef.current += computeScrollAnchorAdjustment({
          itemIndex,
          firstVisibleIndex: firstVisibleIndexRef.current,
          previousHeight,
          nextHeight,
        });
      }
      scheduleMeasureFlush();
    },
    [defaultHeight, scheduleMeasureFlush],
  );

  // One shared ResizeObserver tracks all mounted virtual rows.
  useEffect(() => {
    if (!active || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const key = elementKeysRef.current.get(entry.target);
        if (!key) continue;
        const height =
          entry.borderBoxSize?.[0]?.blockSize ??
          entry.contentRect.height ??
          readNodeHeight(entry.target as HTMLElement);
        applyMeasurement(key, height);
      }
    });
    observerRef.current = observer;
    for (const el of observedElementsRef.current.values()) {
      observer.observe(el);
    }
    return () => {
      observer.disconnect();
      observerRef.current = null;
      if (measureFrameRef.current !== 0) {
        cancelAnimationFrame(measureFrameRef.current);
        measureFrameRef.current = 0;
      }
    };
  }, [active, applyMeasurement]);

  // Keep viewport scrollTop and height in sync with the scroller.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!active || !paneVisible || !scroller) return;

    const syncViewport = () => {
      const nextTop = scroller.scrollTop;
      const nextHeight = scroller.clientHeight || 800;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextTop) < 1 &&
        Math.abs(prev.height - nextHeight) < 1
          ? prev
          : { scrollTop: nextTop, height: nextHeight },
      );
    };

    const onScroll = () => {
      if (scrollFrameRef.current !== 0) return;
      scrollFrameRef.current = requestAnimationFrame(() => {
        scrollFrameRef.current = 0;
        syncViewport();
      });
    };

    syncViewport();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncViewport) : null;
    ro?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (scrollFrameRef.current !== 0) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = 0;
      }
    };
  }, [active, paneVisible, scrollRef]);

  const virtualRange = useMemo(() => {
    if (!active) return undefined;
    // Reference measureVersion so React recomputes offsets after ResizeObserver updates.
    void measureVersion;
    return computeVirtualWindow({
      keys,
      cache: cacheRef.current,
      scrollTop: viewport.scrollTop,
      viewportHeight: viewport.height,
      overscanPx,
      defaultHeight,
    });
  }, [active, defaultHeight, keys, measureVersion, overscanPx, viewport.height, viewport.scrollTop]);

  if (virtualRange) {
    firstVisibleIndexRef.current = virtualRange.firstVisibleIndex;
  }

  // Ensure jump-to-message / search targets mount even when outside the current slice.
  useLayoutEffect(() => {
    if (!active || !paneVisible || !searchTargetKey || !virtualRange) return;
    const index = keyIndexRef.current.get(searchTargetKey);
    if (index === undefined) return;
    if (index >= virtualRange.startIndex && index < virtualRange.endIndex) return;
    const offset = findVirtualKeyOffset(
      keysRef.current,
      cacheRef.current,
      searchTargetKey,
      defaultHeight,
    );
    const scroller = scrollRef.current;
    if (offset === null || !scroller) return;
    const targetTop = Math.max(0, offset - Math.min(160, scroller.clientHeight / 3));
    scroller.scrollTop = targetTop;
    setViewport({ scrollTop: targetTop, height: scroller.clientHeight || viewport.height });
  }, [active, defaultHeight, paneVisible, scrollRef, searchTargetKey, virtualRange, viewport.height]);

  const measureRef = useCallback(
    (key: string) => {
      let cb = refCallbacksRef.current.get(key);
      if (cb) return cb;
      cb = (el: HTMLElement | null) => {
        const prev = observedElementsRef.current.get(key);
        if (prev && prev !== el) {
          observerRef.current?.unobserve(prev);
          observedElementsRef.current.delete(key);
        }
        if (!el) return;
        elementKeysRef.current.set(el, key);
        observedElementsRef.current.set(key, el);
        observerRef.current?.observe(el);
        const initialHeight = readNodeHeight(el);
        if (initialHeight > 0) {
          applyMeasurement(key, initialHeight);
        }
      };
      refCallbacksRef.current.set(key, cb);
      return cb;
    },
    [applyMeasurement],
  );

  // Drop stale ref callbacks when the history shrinks or switches sessions.
  useEffect(() => {
    if (refCallbacksRef.current.size <= keys.length + 64) return;
    const live = keyIndexRef.current;
    for (const key of refCallbacksRef.current.keys()) {
      if (!live.has(key)) {
        refCallbacksRef.current.delete(key);
      }
    }
  }, [keys.length]);

  return useMemo(() => {
    if (!virtualRange) return undefined;
    return {
      startIndex: virtualRange.startIndex,
      endIndex: virtualRange.endIndex,
      topSpacerPx: virtualRange.topSpacerPx,
      bottomSpacerPx: virtualRange.bottomSpacerPx,
      measureRef,
    };
  }, [measureRef, virtualRange]);
}
