import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_VIRTUAL_ITEM_HEIGHT,
  VIRTUALIZATION_THRESHOLD,
  VIRTUAL_OVERSCAN_PX,
  TranscriptHeightCache,
  computeScrollAnchorAdjustment,
  computeVirtualWindow,
  findVirtualKeyOffset,
  isVirtualizationActive,
} from "../src/lib/transcript-virtualizer.ts";

function makeKeys(count) {
  return Array.from({ length: count }, (_, i) => `msg-${i}`);
}

test("isVirtualizationActive activates only above threshold", () => {
  assert.equal(isVirtualizationActive(0), false);
  assert.equal(isVirtualizationActive(VIRTUALIZATION_THRESHOLD), false);
  assert.equal(isVirtualizationActive(VIRTUALIZATION_THRESHOLD + 1), true);
  assert.equal(isVirtualizationActive(5, 4), true);
  assert.equal(isVirtualizationActive(4, 4), false);
});

test("computeVirtualWindow keeps mounted item count bounded on long transcripts", () => {
  const keys = makeKeys(2_000);
  const cache = new TranscriptHeightCache();

  const top = computeVirtualWindow({
    keys,
    cache,
    scrollTop: 0,
    viewportHeight: 800,
    overscanPx: VIRTUAL_OVERSCAN_PX,
    defaultHeight: DEFAULT_VIRTUAL_ITEM_HEIGHT,
  });
  const middle = computeVirtualWindow({
    keys,
    cache,
    scrollTop: 100_000,
    viewportHeight: 800,
    overscanPx: VIRTUAL_OVERSCAN_PX,
    defaultHeight: DEFAULT_VIRTUAL_ITEM_HEIGHT,
  });
  const bottom = computeVirtualWindow({
    keys,
    cache,
    scrollTop: middle.totalHeight,
    viewportHeight: 800,
    overscanPx: VIRTUAL_OVERSCAN_PX,
    defaultHeight: DEFAULT_VIRTUAL_ITEM_HEIGHT,
  });

  const topCount = top.endIndex - top.startIndex;
  const middleCount = middle.endIndex - middle.startIndex;
  const bottomCount = bottom.endIndex - bottom.startIndex;

  assert.ok(topCount > 0 && topCount < 60, `expected bounded top slice, got ${topCount}`);
  assert.ok(middleCount > 0 && middleCount < 60, `expected bounded middle slice, got ${middleCount}`);
  assert.ok(bottomCount > 0 && bottomCount < 60, `expected bounded bottom slice, got ${bottomCount}`);
  assert.equal(top.topSpacerPx, 0);
  assert.ok(top.bottomSpacerPx > 0);
  assert.ok(middle.topSpacerPx > 0);
  assert.ok(middle.bottomSpacerPx > 0);
  assert.equal(bottom.bottomSpacerPx, 0);
  assert.equal(bottom.endIndex, keys.length);
  assert.equal(
    middle.totalHeight,
    keys.length * DEFAULT_VIRTUAL_ITEM_HEIGHT,
  );
  // Spacers + mounted span must equal total height exactly.
  const mountedSpan = middle.offsets[middle.endIndex] - middle.offsets[middle.startIndex];
  assert.equal(middle.topSpacerPx + mountedSpan + middle.bottomSpacerPx, middle.totalHeight);
});

test("computeVirtualWindow honors ResizeObserver-cached heights over estimates", () => {
  const keys = makeKeys(100);
  const cache = new TranscriptHeightCache();
  cache.set("msg-0", 500);
  cache.set("msg-1", 400);
  cache.set("msg-2", 300);
  // Total for first 3 = 1200px, remaining 97 use defaultHeight (100px each -> 9700px).
  const result = computeVirtualWindow({
    keys,
    cache,
    scrollTop: 550,
    viewportHeight: 600,
    overscanPx: 0,
    defaultHeight: 100,
  });

  assert.equal(result.totalHeight, 1200 + 97 * 100);
  assert.equal(result.startIndex, 1);
  assert.equal(result.topSpacerPx, 500);
  assert.equal(result.endIndex, 3);
  assert.equal(result.bottomSpacerPx, 97 * 100);
});

test("TranscriptHeightCache ignores invalid measurements and tracks size", () => {
  const cache = new TranscriptHeightCache();
  assert.equal(cache.set("a", 0), false);
  assert.equal(cache.set("a", -12), false);
  assert.equal(cache.set("a", Number.NaN), false);
  assert.equal(cache.set("a", Number.POSITIVE_INFINITY), false);
  assert.equal(cache.size, 0);

  assert.equal(cache.set("a", 123.4), true);
  assert.equal(cache.get("a"), 123.4);
  // Unchanged within sub-pixel epsilon does not report a change.
  assert.equal(cache.set("a", 123.6), false);
  assert.equal(cache.set("a", 200), true);
  assert.equal(cache.get("a"), 200);
  assert.equal(cache.size, 1);

  cache.delete("a");
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.size, 0);

  cache.set("b", 80);
  cache.clear();
  assert.equal(cache.size, 0);
});

test("findVirtualKeyOffset locates keys outside the currently mounted window", () => {
  const keys = makeKeys(200);
  const cache = new TranscriptHeightCache();
  cache.set("msg-0", 300);
  cache.set("msg-1", 250);

  assert.equal(findVirtualKeyOffset(keys, cache, "msg-0", 100), 0);
  assert.equal(findVirtualKeyOffset(keys, cache, "msg-1", 100), 300);
  assert.equal(findVirtualKeyOffset(keys, cache, "msg-2", 100), 550);
  assert.equal(findVirtualKeyOffset(keys, cache, "msg-10", 100), 550 + 8 * 100);
  assert.equal(findVirtualKeyOffset(keys, cache, "missing", 100), null);
});

test("computeScrollAnchorAdjustment shifts scrollTop only when an item above viewport resizes", () => {
  // Expanded item ends at or before scrollTop -> shift down by +120.
  assert.equal(
    computeScrollAnchorAdjustment({
      itemIndex: 2,
      firstVisibleIndex: 5,
      previousHeight: 100,
      nextHeight: 220,
    }),
    120,
  );
  // Collapsed item above viewport -> shift up by -80.
  assert.equal(
    computeScrollAnchorAdjustment({
      itemIndex: 0,
      firstVisibleIndex: 3,
      previousHeight: 200,
      nextHeight: 120,
    }),
    -80,
  );
  // Item at or below firstVisibleIndex -> no anchor adjustment.
  assert.equal(
    computeScrollAnchorAdjustment({
      itemIndex: 5,
      firstVisibleIndex: 5,
      previousHeight: 100,
      nextHeight: 300,
    }),
    0,
  );
  assert.equal(
    computeScrollAnchorAdjustment({
      itemIndex: 8,
      firstVisibleIndex: 5,
      previousHeight: 100,
      nextHeight: 300,
    }),
    0,
  );
});

test("computeVirtualWindow handles empty and single-item lists cleanly", () => {
  const cache = new TranscriptHeightCache();
  const empty = computeVirtualWindow({
    keys: [],
    cache,
    scrollTop: 0,
    viewportHeight: 800,
  });
  assert.equal(empty.startIndex, 0);
  assert.equal(empty.endIndex, 0);
  assert.equal(empty.topSpacerPx, 0);
  assert.equal(empty.bottomSpacerPx, 0);
  assert.equal(empty.totalHeight, 0);

  const single = computeVirtualWindow({
    keys: ["only"],
    cache,
    scrollTop: 0,
    viewportHeight: 800,
  });
  assert.equal(single.startIndex, 0);
  assert.equal(single.endIndex, 1);
  assert.equal(single.topSpacerPx, 0);
  assert.equal(single.bottomSpacerPx, 0);
  assert.equal(single.totalHeight, DEFAULT_VIRTUAL_ITEM_HEIGHT);
});
