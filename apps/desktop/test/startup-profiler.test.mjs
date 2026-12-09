import assert from "node:assert/strict";
import test from "node:test";
import {
  StartupProfiler,
  sanitizeStartupDetail,
  sanitizeStartupName,
} from "../electron/main/bootstrap/startup-profiler.ts";

test("StartupProfiler records main marks and spans relative to entry origin", async () => {
  let perfNow = 100;
  let epochNow = 1_700_000_000_000;
  const profiler = new StartupProfiler({
    nowPerf: () => perfNow,
    nowEpoch: () => epochNow,
    uptimeMs: () => 42.34,
  });

  profiler.mark("main.entry");
  perfNow += 25.5;
  epochNow += 25.5;
  const endSpan = profiler.startSpan("main.prepareStorage");
  perfNow += 12.2;
  epochNow += 12.2;
  const duration = endSpan({ migrated: false });
  assert.equal(duration, 12.2);

  await profiler.span("backend.startHost", async () => {
    perfNow += 180;
    epochNow += 180;
  });

  const report = profiler.snapshot(true);
  assert.equal(report.processUptimeAtEntryMs, 42.3);
  assert.equal(report.meta.isPackaged, true);
  assert.deepEqual(
    report.marks.map((entry) => ({ name: entry.name, atMs: entry.atMs })),
    [{ name: "main.entry", atMs: 0 }],
  );
  assert.deepEqual(
    report.spans.map((entry) => ({
      name: entry.name,
      startMs: entry.startMs,
      durationMs: entry.durationMs,
      detail: entry.detail,
    })),
    [
      {
        name: "main.prepareStorage",
        startMs: 25.5,
        durationMs: 12.2,
        detail: { migrated: false },
      },
      {
        name: "backend.startHost",
        startMs: 37.7,
        durationMs: 180,
        detail: undefined,
      },
    ],
  );
});

test("StartupProfiler aligns renderer timings and finalizes once on renderer.splashDone", () => {
  let perfNow = 500;
  const originEpoch = 1_700_000_100_000;
  const profiler = new StartupProfiler({
    nowPerf: () => perfNow,
    nowEpoch: () => originEpoch,
    uptimeMs: () => 15,
  });
  profiler.setIsPackaged(false);

  let finalizedReports = 0;
  let latestReport = null;
  profiler.onFinalize((report) => {
    finalizedReports += 1;
    latestReport = report;
  });

  perfNow += 400;
  profiler.mark("window.readyToShow");

  const recorded = profiler.recordRendererBatch([
    { kind: "mark", name: "renderer.scriptStart", epochMs: originEpoch + 410 },
    {
      kind: "span",
      name: "renderer.bootstrap",
      startEpochMs: originEpoch + 450,
      endEpochMs: originEpoch + 620,
      durationMs: 170,
      detail: { sessions: 12 },
    },
    { kind: "mark", name: "renderer.ready", epochMs: originEpoch + 620 },
    { kind: "mark", name: "renderer.splashDone", epochMs: originEpoch + 1040 },
    // Entries after splashDone must be ignored once finalized.
    { kind: "mark", name: "renderer.lateIgnored", epochMs: originEpoch + 2000 },
  ]);

  assert.equal(recorded, 4);
  assert.equal(finalizedReports, 1);
  assert.equal(profiler.isFinalized(), true);
  assert.ok(latestReport);
  assert.equal(latestReport.totalToReadyToShowMs, 400);
  assert.equal(latestReport.totalToRendererReadyMs, 620);
  assert.equal(latestReport.totalToSplashDoneMs, 1040);
  assert.equal(
    latestReport.marks.some((entry) => entry.name === "renderer.lateIgnored"),
    false,
  );

  // Calling finalize again is idempotent and does not re-fire listeners.
  profiler.finalize();
  assert.equal(finalizedReports, 1);
});

test("StartupProfiler rejects invalid names and strips non-primitive detail fields", () => {
  assert.equal(sanitizeStartupName("valid.phase:sub_1-a"), "valid.phase:sub_1-a");
  assert.equal(sanitizeStartupName("bad name with spaces"), null);
  assert.equal(sanitizeStartupName(""), null);
  assert.equal(sanitizeStartupName("a".repeat(65)), null);

  const detail = sanitizeStartupDetail({
    count: 5,
    ok: true,
    label: "x".repeat(200),
    nested: { secret: "drop" },
    bad: Number.NaN,
    "invalid key": "drop",
  });
  assert.deepEqual(detail, {
    count: 5,
    ok: true,
    label: "x".repeat(120),
  });
});
