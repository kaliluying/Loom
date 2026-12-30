/**
 * Window virtualizer for long chat transcripts.
 *
 * Uses a per-key height cache (populated by ResizeObserver measurements in the
 * hook layer) to keep the mounted DOM slice bounded to the visible viewport
 * plus overscan regardless of how many history rows are loaded.
 */

/** Minimum history entry count before window virtualization activates. */
export const VIRTUALIZATION_THRESHOLD = 40;

/** Default estimated height (px) for unmeasured transcript entries. */
export const DEFAULT_VIRTUAL_ITEM_HEIGHT = 120;

/** Vertical overscan (px) kept mounted above and below the viewport. */
export const VIRTUAL_OVERSCAN_PX = 800;

/** Ignore sub-pixel ResizeObserver jitter smaller than this threshold. */
const HEIGHT_CHANGE_EPSILON_PX = 0.5;

export function isVirtualizationActive(
  itemCount: number,
  threshold: number = VIRTUALIZATION_THRESHOLD,
): boolean {
  return itemCount > threshold;
}

export class TranscriptHeightCache {
  private readonly heights = new Map<string, number>();

  get size(): number {
    return this.heights.size;
  }

  get(key: string): number | undefined {
    return this.heights.get(key);
  }

  /**
   * Store a measured height for `key`.
   * Returns `true` only when the height changed meaningfully (> 0.5px).
   */
  set(key: string, height: number): boolean {
    if (!Number.isFinite(height) || height <= 0) return false;
    const previous = this.heights.get(key);
    if (
      previous !== undefined &&
      Math.abs(previous - height) < HEIGHT_CHANGE_EPSILON_PX
    ) {
      return false;
    }
    this.heights.set(key, height);
    return true;
  }

  delete(key: string): void {
    this.heights.delete(key);
  }

  clear(): void {
    this.heights.clear();
  }
}

export type VirtualWindowInput = {
  keys: readonly string[];
  cache: TranscriptHeightCache;
  scrollTop: number;
  viewportHeight: number;
  overscanPx?: number;
  defaultHeight?: number;
};

export type VirtualWindow = {
  startIndex: number;
  endIndex: number;
  firstVisibleIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeight: number;
  /** Prefix sums of item heights: length is `keys.length + 1`. */
  offsets: number[];
};

function findFirstEndingAfter(offsets: readonly number[], target: number): number {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (offsets[mid + 1] <= target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

function findLastStartingBefore(
  offsets: readonly number[],
  target: number,
): number {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] < target) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

function buildOffsets(
  keys: readonly string[],
  cache: TranscriptHeightCache,
  defaultHeight: number,
): number[] {
  const offsets = new Array<number>(keys.length + 1);
  offsets[0] = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const measured = cache.get(keys[i]);
    offsets[i + 1] = offsets[i] + (measured ?? defaultHeight);
  }
  return offsets;
}

/**
 * Compute the bounded slice of entries intersecting the viewport plus overscan.
 */
export function computeVirtualWindow({
  keys,
  cache,
  scrollTop,
  viewportHeight,
  overscanPx = VIRTUAL_OVERSCAN_PX,
  defaultHeight = DEFAULT_VIRTUAL_ITEM_HEIGHT,
}: VirtualWindowInput): VirtualWindow {
  const count = keys.length;
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      firstVisibleIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeight: 0,
      offsets: [0],
    };
  }

  const offsets = buildOffsets(keys, cache, defaultHeight);
  const totalHeight = offsets[count];
  const safeViewport = Math.max(0, viewportHeight);
  const maxScrollTop = Math.max(0, totalHeight - safeViewport);
  const clampedTop = Math.min(Math.max(0, scrollTop), maxScrollTop);

  const visibleTop = clampedTop;
  const visibleBottom = clampedTop + safeViewport;
  const overscanTop = Math.max(0, visibleTop - Math.max(0, overscanPx));
  const overscanBottom = Math.min(
    totalHeight,
    visibleBottom + Math.max(0, overscanPx),
  );

  const firstVisibleIndex = findFirstEndingAfter(offsets, visibleTop);
  const startIndex = findFirstEndingAfter(offsets, overscanTop);
  const lastIndex = findLastStartingBefore(offsets, overscanBottom);
  const endIndex = Math.min(count, Math.max(startIndex + 1, lastIndex + 1));

  const topSpacerPx = offsets[startIndex];
  const bottomSpacerPx = Math.max(0, totalHeight - offsets[endIndex]);

  return {
    startIndex,
    endIndex,
    firstVisibleIndex,
    topSpacerPx,
    bottomSpacerPx,
    totalHeight,
    offsets,
  };
}

/**
 * Resolve the scroll offset (px) for a target key using cached/estimated heights.
 * Returns `null` when the key is not present.
 */
export function findVirtualKeyOffset(
  keys: readonly string[],
  cache: TranscriptHeightCache,
  targetKey: string,
  defaultHeight: number = DEFAULT_VIRTUAL_ITEM_HEIGHT,
): number | null {
  let offset = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === targetKey) return offset;
    offset += cache.get(key) ?? defaultHeight;
  }
  return null;
}

/**
 * Compute how much `scrollTop` should shift when a measured item resizes so
 * visible rows stay anchored during dynamic expand/collapse.
 */
export function computeScrollAnchorAdjustment({
  itemIndex,
  firstVisibleIndex,
  previousHeight,
  nextHeight,
}: {
  itemIndex: number;
  firstVisibleIndex: number;
  previousHeight: number;
  nextHeight: number;
}): number {
  if (itemIndex >= firstVisibleIndex) return 0;
  return nextHeight - previousHeight;
}
