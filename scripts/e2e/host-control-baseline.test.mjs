import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  bytesToMiB,
  computeLatencyStats,
  computeNumericSummary,
  parseBenchArgs,
} from "./host-control-bench-stats.mjs";
import {
  createResponseLossProxy,
  runHostControlBaselineScenario,
} from "./host-control-baseline.mts";
import {
  HOST_LAUNCHER_ENV,
  createPythonHostLauncher,
  parseLauncherArg,
  resolveHostLauncher,
  resolveHostLauncherName,
} from "./host-control-launcher.mts";
import {
  assertContractMatch,
  diffContractResponse,
  extractPythonDesktopRpcMethods,
  extractReachableDesktopRpcMethods,
  extractTypedRpcsFromProto,
  normalizeContractValue,
  validateHostControlCoverage,
} from "./host-control-surface.mts";

const repoRoot = resolve(import.meta.dirname, "../..");

test("launcher selection resolves python by default and rejects unknown launchers", () => {
  assert.equal(resolveHostLauncherName(undefined, {}), "python");
  assert.equal(resolveHostLauncherName(undefined, { [HOST_LAUNCHER_ENV]: "python" }), "python");
  assert.equal(parseLauncherArg(["--foo", "--launcher", "python"]), "python");
  assert.equal(parseLauncherArg(["--launcher=python"]), "python");
  assert.equal(parseLauncherArg(["--foo"]), undefined);

  const pythonLauncher = resolveHostLauncher("python");
  assert.equal(pythonLauncher.name, "python");
  const nodeLauncher = resolveHostLauncher("node");
  assert.equal(nodeLauncher.name, "node");

  assert.throws(
    () => resolveHostLauncher("unknown"),
    (error) =>
      error instanceof Error &&
      error.message.includes("unknown") &&
      error.message.includes("python") &&
      error.message.includes("node"),
  );
});

test("python launcher fails fast when process exits before emitting READY", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcb-ready-"));
  try {
    const launcher = createPythonHostLauncher({ pythonBin: process.execPath });
    await assert.rejects(
      launcher.start({ root: dir, entrypoint: ["-e", "process.exit(2)"] }),
      /READY|exited during startup/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HostControl coverage maps all typed RPCs and reachable ExecuteDesktopRpc methods and flags unmapped ops", async () => {
  const [protoSource, bridgeSource, rpcPySource, capPySource, manifestRaw] = await Promise.all([
    readFile(resolve(repoRoot, "packages/host-protocol/proto/agent_host/v1/host.proto"), "utf8"),
    readFile(resolve(repoRoot, "apps/desktop/electron/main/python-host-bridge.ts"), "utf8"),
    readFile(resolve(repoRoot, "apps/python-host/pi_host/rpc.py"), "utf8"),
    readFile(resolve(repoRoot, "apps/python-host/pi_host/capabilities.py"), "utf8"),
    readFile(resolve(repoRoot, "scripts/e2e/host-control-coverage.json"), "utf8"),
  ]);

  const typedRpcs = extractTypedRpcsFromProto(protoSource);
  const desktopRpcMethods = extractReachableDesktopRpcMethods(bridgeSource);
  const pythonHandledMethods = extractPythonDesktopRpcMethods(rpcPySource, capPySource);
  const manifest = JSON.parse(manifestRaw);

  assert.ok(typedRpcs.length > 0);
  assert.ok(desktopRpcMethods.length > 0);
  assert.ok(pythonHandledMethods.length > 0);
  assert.deepEqual(
    desktopRpcMethods.filter((method) => !pythonHandledMethods.includes(method)),
    ["network.configureSystemProxyRelay"],
  );

  const validation = validateHostControlCoverage({
    typedRpcs,
    desktopRpcMethods,
    manifest,
    repoRoot,
  });
  assert.equal(validation.ok, true, validation.errors.join("\n"));
  assert.equal(validation.summary.typedTotal, typedRpcs.length);
  assert.equal(
    validation.summary.typedCovered + validation.summary.typedUnsupported + validation.summary.typedGaps,
    typedRpcs.length,
  );
  assert.equal(validation.summary.desktopTotal, desktopRpcMethods.length);
  assert.equal(
    validation.summary.desktopCovered +
      validation.summary.desktopUnsupported +
      validation.summary.desktopGaps,
    desktopRpcMethods.length,
  );

  const missingTyped = validateHostControlCoverage({
    typedRpcs: [...typedRpcs, "UnmappedDemoRpc"],
    desktopRpcMethods,
    manifest,
    repoRoot,
  });
  assert.equal(missingTyped.ok, false);
  assert.ok(missingTyped.errors.some((line) => line.includes("UnmappedDemoRpc")));

  const missingDesktop = validateHostControlCoverage({
    typedRpcs,
    desktopRpcMethods: [...desktopRpcMethods, "demo.unmappedMethod"],
    manifest,
    repoRoot,
  });
  assert.equal(missingDesktop.ok, false);
  assert.ok(missingDesktop.errors.some((line) => line.includes("demo.unmappedMethod")));

  const staleManifest = {
    ...manifest,
    typedRpcs: {
      ...manifest.typedRpcs,
      StaleRemovedRpc: { status: "gap", targetTicket: "99", reason: "stale test entry" },
    },
  };
  const staleCheck = validateHostControlCoverage({
    typedRpcs,
    desktopRpcMethods,
    manifest: staleManifest,
    repoRoot,
  });
  assert.equal(staleCheck.ok, false);
  assert.ok(staleCheck.errors.some((line) => line.includes("StaleRemovedRpc")));

  assert.throws(
    () => extractTypedRpcsFromProto("syntax = \"proto3\";"),
    /HostControl/,
  );

  const extractedBridge = extractReachableDesktopRpcMethods(`
    switch (method) {
      case "direct.rpc":
        return this.client.directRpc();
      case "desktop.withGuard": {
        if (!params?.id) return [];
        return await this.client.executeDesktopRpc(method, params);
      }
      case "desktop.aliasA":
      case "desktop.aliasB":
        return await this.client.executeDesktopRpc(method, params);
      default:
        throw new Error("unknown");
    }
  `);
  assert.deepEqual(extractedBridge, ["desktop.aliasA", "desktop.aliasB", "desktop.withGuard"]);

  const invalidManifest = validateHostControlCoverage({
    typedRpcs: ["CoveredEmpty", "CoveredMissingFile", "BadUnsupported", "BadGap", "BadStatus"],
    desktopRpcMethods: [],
    manifest: {
      version: 1,
      typedRpcs: {
        CoveredEmpty: { status: "covered", scenarios: [], ticket: "01" },
        CoveredMissingFile: {
          status: "covered",
          scenarios: ["scripts/e2e/does-not-exist.mts"],
          ticket: "01",
        },
        BadUnsupported: {
          status: "unsupported",
          scenarios: [],
          ticket: "01",
          expectedGrpcCode: Number.NaN,
          reason: "bad code",
        },
        BadGap: { status: "gap", targetTicket: "", reason: "" },
        BadStatus: { status: "covered", scenarios: [], ticket: "01" },
      },
      desktopRpcMethods: undefined,
    },
    repoRoot,
  });
  assert.equal(invalidManifest.ok, false);
  assert.ok(invalidManifest.errors.some((line) => line.includes("`desktopRpcMethods` is missing")));
  assert.ok(invalidManifest.errors.some((line) => line.includes("CoveredEmpty")));
  assert.ok(invalidManifest.errors.some((line) => line.includes("does-not-exist.mts")));
  assert.ok(invalidManifest.errors.some((line) => line.includes("expectedGrpcCode")));
  assert.ok(invalidManifest.errors.some((line) => line.includes("BadGap")));

  const badStatusCheck = validateHostControlCoverage({
    typedRpcs: ["UnknownStatusRpc"],
    desktopRpcMethods: [],
    manifest: {
      version: 1,
      typedRpcs: { UnknownStatusRpc: { status: "invalid-status" } },
      desktopRpcMethods: {},
    },
    repoRoot,
  });
  assert.equal(badStatusCheck.ok, false);
  assert.ok(badStatusCheck.errors.some((line) => line.includes("Invalid coverage status")));
});

test("contract normalization preserves references and detects changed responses, order, and errors", async () => {
  const firstRun = normalizeContractValue(
    {
      session: {
        id: "sess_111111111111",
        projectRoot: "/tmp/hcb-alpha/project",
        title: "baseline response loss",
        status: "active",
        createdAtMs: 1700000000001,
        updatedAtMs: 1700000000002,
        deletedAtMs: 0,
      },
      events: [
        { eventId: "evt_aaaa", sessionId: "sess_111111111111", type: "session.created", revision: 1 },
        { eventId: "evt_bbbb", sessionId: "sess_111111111111", type: "session.renamed", revision: 2 },
      ],
    },
    { pathMap: { "/tmp/hcb-alpha": "<profile-root>" } },
  );

  const secondRun = normalizeContractValue(
    {
      session: {
        id: "sess_999999999999",
        projectRoot: "/var/folders/beta/project",
        title: "baseline response loss",
        status: "active",
        createdAtMs: 1800000000100,
        updatedAtMs: 1800000000500,
        deletedAtMs: 0,
      },
      events: [
        { eventId: "evt_xxxx", sessionId: "sess_999999999999", type: "session.created", revision: 1 },
        { eventId: "evt_yyyy", sessionId: "sess_999999999999", type: "session.renamed", revision: 2 },
      ],
    },
    { pathMap: { "/var/folders/beta": "<profile-root>" } },
  );

  assert.equal(diffContractResponse(firstRun, secondRun).ok, true);
  assertContractMatch(firstRun, secondRun, "equivalent normalized Host responses");

  const mutatedField = normalizeContractValue(
    {
      session: {
        id: "sess_999999999999",
        projectRoot: "/var/folders/beta/project",
        title: "unexpected title",
        status: "active",
        createdAtMs: 1800000000100,
        updatedAtMs: 1800000000500,
        deletedAtMs: 0,
      },
      events: [
        { eventId: "evt_xxxx", sessionId: "sess_999999999999", type: "session.created", revision: 1 },
        { eventId: "evt_yyyy", sessionId: "sess_999999999999", type: "session.renamed", revision: 2 },
      ],
    },
    { pathMap: { "/var/folders/beta": "<profile-root>" } },
  );
  const fieldDiff = diffContractResponse(firstRun, mutatedField);
  assert.equal(fieldDiff.ok, false);
  assert.ok(fieldDiff.mismatches.some((item) => item.path === "$.session.title"));

  const brokenRef = normalizeContractValue(
    {
      session: {
        id: "sess_999999999999",
        projectRoot: "/var/folders/beta/project",
        title: "baseline response loss",
        status: "active",
        createdAtMs: 1800000000100,
        updatedAtMs: 1800000000500,
        deletedAtMs: 0,
      },
      events: [
        { eventId: "evt_xxxx", sessionId: "sess_other00000000", type: "session.created", revision: 1 },
        { eventId: "evt_yyyy", sessionId: "sess_999999999999", type: "session.renamed", revision: 2 },
      ],
    },
    { pathMap: { "/var/folders/beta": "<profile-root>" } },
  );
  const refDiff = diffContractResponse(firstRun, brokenRef);
  assert.equal(refDiff.ok, false);
  assert.ok(refDiff.mismatches.some((item) => item.path === "$.events[0].sessionId"));

  const reorderedEvents = normalizeContractValue(
    {
      session: {
        id: "sess_999999999999",
        projectRoot: "/var/folders/beta/project",
        title: "baseline response loss",
        status: "active",
        createdAtMs: 1800000000100,
        updatedAtMs: 1800000000500,
        deletedAtMs: 0,
      },
      events: [
        { eventId: "evt_yyyy", sessionId: "sess_999999999999", type: "session.renamed", revision: 2 },
        { eventId: "evt_xxxx", sessionId: "sess_999999999999", type: "session.created", revision: 1 },
      ],
    },
    { pathMap: { "/var/folders/beta": "<profile-root>" } },
  );
  const orderDiff = diffContractResponse(firstRun, reorderedEvents);
  assert.equal(orderDiff.ok, false);
  assert.ok(orderDiff.mismatches.some((item) => item.path === "$.events[0].type"));

  const errorDiff = diffContractResponse({ error: { code: 6 } }, { error: { code: 3 } });
  assert.equal(errorDiff.ok, false);
  assert.ok(errorDiff.mismatches.some((item) => item.path === "$.error.code"));

  const artifactFirst = normalizeContractValue({
    artifactId: "artifact_11111111",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:05:00.000Z",
  });
  assert.deepEqual(artifactFirst, {
    artifactId: "<id:1>",
    createdAt: "<iso-ts:1>",
    updatedAt: "<iso-ts:2>",
  });

  const swappedTimestamps = normalizeContractValue({
    session: {
      id: "sess_999999999999",
      projectRoot: "/var/folders/beta/project",
      title: "baseline response loss",
      status: "active",
      createdAtMs: 1800000000500,
      updatedAtMs: 1800000000100,
      deletedAtMs: 0,
    },
    events: [
      { eventId: "evt_xxxx", sessionId: "sess_999999999999", type: "session.created", revision: 1 },
      { eventId: "evt_yyyy", sessionId: "sess_999999999999", type: "session.renamed", revision: 2 },
    ],
  }, { pathMap: { "/var/folders/beta": "<profile-root>" } });
  const timestampOrderDiff = diffContractResponse(firstRun, swappedTimestamps);
  assert.equal(timestampOrderDiff.ok, false);
  assert.ok(timestampOrderDiff.mismatches.some((item) => item.path === "$.session.createdAtMs"));

  const swappedIso = normalizeContractValue({
    artifactId: "artifact_22222222",
    createdAt: "2026-02-01T00:05:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
  });
  const isoDiff = diffContractResponse(artifactFirst, swappedIso);
  assert.equal(isoDiff.ok, false);
  assert.ok(isoDiff.mismatches.some((item) => item.path === "$.createdAt"));

  const projectBaselineContract = (actual) => {
    assert.equal(actual.session.title, "baseline response loss");
    assert.equal(actual.renamedSession.id, actual.session.id);
    assert.equal(actual.renamedSession.title, "baseline recovered title");
    return normalizeContractValue(
      {
        session: {
          id: actual.session.id,
          projectRoot: actual.session.projectRoot,
          title: actual.session.title,
          status: actual.session.status,
          createdAtMs: actual.session.createdAtMs,
          updatedAtMs: actual.session.updatedAtMs,
          deletedAtMs: actual.session.deletedAtMs,
        },
        beforeRestartEvents: actual.beforeRestartSnapshot.events.map((event) => ({
          eventId: event.eventId,
          revision: event.revision,
          type: event.type,
          sessionId: event.sessionId,
          terminal: event.terminal,
        })),
        renamedSession: {
          id: actual.renamedSession.id,
          title: actual.renamedSession.title,
          status: actual.renamedSession.status,
          updatedAtMs: actual.renamedSession.updatedAtMs,
        },
        liveRenameEvent: {
          eventId: actual.liveRenameEvent.eventId,
          type: actual.liveRenameEvent.type,
          sessionId: actual.liveRenameEvent.sessionId,
          terminal: actual.liveRenameEvent.terminal,
        },
      },
      { pathMap: { [actual.profileRoot]: "<profile-root>" } },
    );
  };

  const expectedSpec = {
    session: {
      id: "<id:1>",
      projectRoot: "<profile-root>/project",
      title: "baseline response loss",
      status: "active",
      createdAtMs: "<ts:1>",
      updatedAtMs: "<ts:1>",
      deletedAtMs: 0,
    },
    beforeRestartEvents: [
      {
        eventId: "<id:2>",
        revision: 1,
        type: "session.created",
        sessionId: "<id:1>",
        terminal: false,
      },
    ],
    renamedSession: {
      id: "<id:1>",
      title: "baseline recovered title",
      status: "active",
      updatedAtMs: "<ts:2>",
    },
    liveRenameEvent: {
      eventId: "<id:3>",
      type: "session.renamed",
      sessionId: "<id:1>",
      terminal: false,
    },
  };

  // Consolidated dual-Host verification: identical scenario on Python and Node against independent contract & parity diff.
  const pythonActual = await runHostControlBaselineScenario(resolveHostLauncher("python"));
  assert.equal(pythonActual.launcher, "python");
  const normalizedPython = projectBaselineContract(pythonActual);
  assertContractMatch(expectedSpec, normalizedPython, "Python Host baseline contract");

  const nodeActual = await runHostControlBaselineScenario(resolveHostLauncher("node"));
  assert.equal(nodeActual.launcher, "node");
  const normalizedNode = projectBaselineContract(nodeActual);
  assertContractMatch(expectedSpec, normalizedNode, "Node Host baseline contract");
  assertContractMatch(normalizedPython, normalizedNode, "Python vs Node baseline parity");

  const driftedClone = structuredClone(normalizedNode);
  driftedClone.renamedSession.title = "drifted title";
  assert.throws(
    () => assertContractMatch(expectedSpec, driftedClone, "drifted response"),
    (error) => error instanceof Error && error.message.includes("$.renamedSession.title"),
  );
});

test("response-loss proxy rejects concurrent arm calls and settles on close", {
  skip: process.platform === "win32",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hcb-proxy-"));
  const proxy = await createResponseLossProxy(join(dir, "missing.sock"), join(dir, "proxy.sock"));
  try {
    const first = proxy.armDropNextServerResponse();
    assert.throws(() => proxy.armDropNextServerResponse(), /already armed/);
    const settled = first.catch((error) => error);
    await proxy.close();
    const error = await settled;
    assert.match(error.message, /closed before dropping/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("benchmark stats helper computes median, p95, MiB conversions, and CLI flags accurately", () => {
  const stats = computeLatencyStats([10, 2, 4, 8, 6, 12, 14, 16, 18, 20]);
  assert.equal(stats.sampleCount, 10);
  assert.equal(stats.minMs, 2);
  assert.equal(stats.medianMs, 11);
  assert.equal(stats.p95Ms, 20);
  assert.equal(stats.meanMs, 11);
  assert.equal(stats.maxMs, 20);

  const empty = computeLatencyStats([]);
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.medianMs, null);
  assert.equal(empty.p95Ms, null);

  assert.deepEqual(computeNumericSummary([3.126, 1.124, 2.125], 2), {
    sampleCount: 3,
    min: 1.12,
    median: 2.13,
    mean: 2.13,
    max: 3.13,
  });
  assert.deepEqual(computeNumericSummary([]), {
    sampleCount: 0,
    min: null,
    median: null,
    mean: null,
    max: null,
  });

  assert.equal(bytesToMiB(1024 * 1024 * 2.5), 2.5);
  assert.equal(bytesToMiB(1_572_864), 1.5);
  assert.equal(bytesToMiB(-1), null);
  assert.equal(bytesToMiB(Number.NaN), null);

  const parsed = parseBenchArgs([
    "--launcher",
    "python",
    "--cold-runs",
    "5",
    "--rpc-samples=50",
    "--sqlite-runs",
    "3",
    "--sqlite-concurrency",
    "4",
    "--sqlite-ops-per-worker",
    "10",
    "--build-installer",
    "--json",
    "--out",
    "/tmp/out.json",
  ]);
  assert.deepEqual(parsed, {
    launcher: "python",
    coldRuns: 5,
    rpcSamples: 50,
    sqliteRuns: 3,
    sqliteConcurrency: 4,
    sqliteOpsPerWorker: 10,
    buildInstaller: true,
    json: true,
    outPath: "/tmp/out.json",
  });

  assert.throws(() => parseBenchArgs(["--cold-runs", "0"]), /positive integer/);
  assert.throws(() => parseBenchArgs(["--cold-runs", "abc"]), /positive integer/);
  assert.throws(() => parseBenchArgs(["--out"]), /Missing value/);
  assert.throws(() => parseBenchArgs(["--nope"]), /Unknown benchmark option/);
});
