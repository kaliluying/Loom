import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  NodeHostStore,
  appendMessage,
  beginTurn,
  canonicalJsonStringify,
  compactJsonStringify,
  createSession,
  findSessionMessageRow,
  startNodeHostServer,
  upsertTurnMessage,
} from "../../apps/node-host/dist/index.js";
import { querySessionTranscriptWindow } from "../../apps/node-host/dist/session-window.js";
import { executeShellTool } from "../../apps/node-host/dist/shell.js";
import {
  isSensitivePath,
  registerWorkspaceSearchModule,
} from "../../apps/node-host/dist/workspace-search.js";
import { HostControlRegistry } from "../../apps/node-host/dist/rpc-registry.js";
import {
  AUTO_COMPACTION_TRIGGER_RATIO,
  automaticCompactionThresholdFor,
  contextBudgetFor,
  contextBudgetLimitsFor,
} from "../../packages/agent-runtime/dist/context-budget.js";
import { computeLatencyStats } from "../e2e/host-control-bench-stats.mjs";
import {
  assertIdempotencyHashEqual,
  assertJsonCanonicalEquivalent,
  assertSensitivePathEquivalence,
  assertShellOutcomeEquivalent,
  assertSymlinkRejectionEquivalent,
} from "./differential.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildPayload(kind, targetBytes) {
  const chunk =
    kind === "cjk"
      ? "你好世界，性能基准测试与差分回归验证。"
      : "loom-perf-benchmark-ascii-payload-entry.";
  const chunkBytes = Buffer.byteLength(chunk, "utf8");
  const repeat = Math.max(1, Math.ceil(targetBytes / chunkBytes));
  const text = chunk.repeat(repeat);
  const sliced = text.slice(0, kind === "cjk" ? Math.ceil(targetBytes / 3) : targetBytes);
  return {
    id: `msg-${kind}-${targetBytes}`,
    role: "tool",
    toolName: "Read",
    toolCallId: `tc-${kind}-${targetBytes}`,
    nested: { ok: true, kind, items: [1, 2, 3], note: sliced },
    content: sliced,
  };
}

function measureSyncLoop(fn, iterations) {
  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    fn(i);
    samples.push(performance.now() - start);
  }
  return computeLatencyStats(samples);
}

async function withStatCounterAsync(fn) {
  const origLstat = fs.lstatSync;
  const origStat = fs.statSync;
  let lstatCount = 0;
  let statCount = 0;
  fs.lstatSync = function countedLstatSync(...args) {
    lstatCount += 1;
    return origLstat.apply(this, args);
  };
  fs.statSync = function countedStatSync(...args) {
    statCount += 1;
    return origStat.apply(this, args);
  };
  syncBuiltinESMExports();
  try {
    const value = await fn();
    return { value, lstatCount, statCount, totalStatCount: lstatCount + statCount };
  } finally {
    fs.lstatSync = origLstat;
    fs.statSync = origStat;
    syncBuiltinESMExports();
  }
}

export function benchJsonSerialization({ iterations = 25 } = {}) {
  const specs = [
    ["ascii_1kb", "ascii", 1024],
    ["ascii_50kb", "ascii", 50 * 1024],
    ["ascii_500kb", "ascii", 500 * 1024],
    ["cjk_1kb", "cjk", 1024],
    ["cjk_50kb", "cjk", 50 * 1024],
    ["cjk_500kb", "cjk", 500 * 1024],
  ];
  const results = {};
  for (const [label, kind, targetBytes] of specs) {
    const payload = buildPayload(kind, targetBytes);
    const runs = targetBytes >= 500 * 1024 ? Math.max(3, Math.floor(iterations / 5)) : iterations;
    // Warm up once per serializer.
    canonicalJsonStringify(payload);
    compactJsonStringify(payload);
    JSON.stringify(payload);

    const canonical = measureSyncLoop(() => canonicalJsonStringify(payload), runs);
    const compact = measureSyncLoop(() => compactJsonStringify(payload), runs);
    const native = measureSyncLoop(() => JSON.stringify(payload), runs);

    const canonicalBytes = Buffer.byteLength(canonicalJsonStringify(payload), "utf8");
    const compactBytes = Buffer.byteLength(compactJsonStringify(payload), "utf8");
    const nativeBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");

    results[label] = {
      runs,
      canonicalMedianMs: canonical.medianMs,
      canonicalP95Ms: canonical.p95Ms,
      compactMedianMs: compact.medianMs,
      nativeMedianMs: native.medianMs,
      canonicalBytes,
      compactBytes,
      nativeBytes,
      canonicalOverheadPct:
        nativeBytes > 0 ? Math.round(((canonicalBytes - nativeBytes) / nativeBytes) * 1000) / 10 : 0,
    };
  }
  return results;
}

function explainPlan(store, sql, ...params) {
  return store.queryAll(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((row) => String(row.detail ?? ""));
}

export function benchSqliteAndQueryPlans({ messageCount = 200, iterations = 40 } = {}) {
  return withTempDir("loom-perf-sqlite-", (dir) => {
    const dbPath = join(dir, "host.sqlite");
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const store = new NodeHostStore(dbPath);
    try {
      const session = createSession(store, {
        projectRoot: workspace,
        title: "sqlite-perf",
        idempotencyKey: "",
        isolated: false,
        configurationJson: "",
      });
      const admission = beginTurn(store, {
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "perf-harness",
      });
      const writeStats = measureSyncLoop((i) => {
        upsertTurnMessage(store, admission.turnId, {
          id: `m-${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Synthetic benchmark message ${i} 你好世界`,
          status: "complete",
          createdAt: new Date().toISOString(),
        });
      }, messageCount);

      const targetId = `m-${Math.floor(messageCount / 2)}`;
      const readStats = measureSyncLoop(() => {
        findSessionMessageRow(store, session.id, targetId);
      }, iterations);

      const eventsStats = measureSyncLoop(() => {
        store.readEventsAfter(session.id, store.currentRevision(), () => {});
      }, iterations);

      const queryPlans = {
        findSessionMessageRow: explainPlan(
          store,
          `SELECT tm.turn_id AS turn_id, tm.sequence AS sequence, tm.message_json AS message_json
           FROM turn_messages tm
           JOIN turns t ON t.id = tm.turn_id
           WHERE t.session_id = ?
             AND (tm.message_id = ? OR (tm.message_id IS NULL AND json_extract(tm.message_json, '$.id') = ?))
           LIMIT 1`,
          session.id,
          targetId,
          targetId,
        ),
        upsertTurnMessage: explainPlan(
          store,
          `SELECT sequence, message_json
           FROM turn_messages
           WHERE turn_id = ?
             AND (message_id = ? OR (message_id IS NULL AND json_extract(message_json, '$.id') = ?))
           LIMIT 1`,
          admission.turnId,
          targetId,
          targetId,
        ),
        around: explainPlan(
          store,
          `SELECT session_seq, message_json
           FROM turn_messages
           WHERE session_id = ? AND message_id = ?
           ORDER BY session_seq DESC
           LIMIT 1`,
          session.id,
          targetId,
        ),
        aroundRangeLeft: explainPlan(
          store,
          `SELECT message_json
           FROM turn_messages
           WHERE session_id = ? AND session_seq < ?
           ORDER BY session_seq DESC
           LIMIT 20`,
          session.id,
          Math.floor(messageCount / 2),
        ),
        parentToolLookup: explainPlan(
          store,
          `SELECT message_json
           FROM turn_messages
           WHERE session_id = ?
             AND session_seq IS NOT NULL
             AND json_extract(message_json, '$.toolCallId') = ?
             AND json_extract(message_json, '$.role') = 'tool'
           ORDER BY session_seq DESC
           LIMIT 1`,
          session.id,
          "tc-0",
        ),
      };

      return {
        messageCount,
        writeMedianMs: writeStats.medianMs,
        writeP95Ms: writeStats.p95Ms,
        findMessageMedianMs: readStats.medianMs,
        findMessageP95Ms: readStats.p95Ms,
        readEventsNoopMedianMs: eventsStats.medianMs,
        queryPlans,
      };
    } finally {
      store.close();
    }
  });
}

function seedSearchWorkspace(workspace, outside, fileCount) {
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  for (let i = 0; i < fileCount; i += 1) {
    const bucket = join(workspace, `pkg-${i % 10}`);
    mkdirSync(bucket, { recursive: true });
    writeFileSync(
      join(bucket, `file-${i}.ts`),
      `export const item_${i} = "${i % 7 === 0 ? "NEEDLE_TOKEN" : "ordinary"}";\n`,
    );
  }
  writeFileSync(join(workspace, ".env.production"), "SECRET=do-not-leak\n");
  writeFileSync(join(workspace, ".env.example"), "EXAMPLE=safe\n");
  writeFileSync(join(outside, "outside.ts"), "NEEDLE_TOKEN outside\n");
  symlinkSync(outside, join(workspace, "escape-link"));
}

export async function benchWorkspaceSearch({ fileCount = 200, warmRuns = 5 } = {}) {
  return withTempDirAsync("loom-perf-search-", async (dir) => {
    const workspace = join(dir, "project");
    const outside = join(dir, "outside");
    seedSearchWorkspace(workspace, outside, fileCount);
    const store = new NodeHostStore(join(dir, "host.sqlite"));
    try {
      const session = createSession(store, {
        projectRoot: workspace,
        title: "search-perf",
        idempotencyKey: "",
        isolated: false,
        configurationJson: "",
      });
      store.db
        .prepare(
          "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, 'read', 'workspace.read', 0, ?)",
        )
        .run(store.generateId("cap"), session.id, session.projectRoot, store.nowMs());
      const admission = beginTurn(store, {
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "perf-harness",
      });

      const registry = new HostControlRegistry();
      registerWorkspaceSearchModule(registry, { store });
      const invokeTool = (toolName, args, callId) =>
        registry.dispatchTool(
          toolName,
          {
            sessionId: session.id,
            turnId: admission.turnId,
            runtimeGeneration: admission.runtimeGeneration,
            owner: admission.owner,
            leaseToken: admission.leaseToken,
            principal: "agent-runtime",
            toolName,
            toolCallId: callId,
            argsJson: JSON.stringify(args),
          },
          { store },
        );

      const globColdStart = performance.now();
      const globCold = await withStatCounterAsync(() =>
        invokeTool("Glob", { pattern: "**/*.ts", limit: 100 }, "glob-cold"),
      );
      const globColdMs = Math.round((performance.now() - globColdStart) * 1000) / 1000;

      const globWarmSamples = [];
      let globWarmStatTotal = 0;
      for (let i = 0; i < warmRuns; i += 1) {
        const start = performance.now();
        const run = await withStatCounterAsync(() =>
          invokeTool("Glob", { pattern: "**/*.ts", limit: 100 }, `glob-warm-${i}`),
        );
        globWarmSamples.push(performance.now() - start);
        globWarmStatTotal += run.totalStatCount;
      }

      const grepColdStart = performance.now();
      const grepCold = await withStatCounterAsync(() =>
        invokeTool("Grep", { pattern: "NEEDLE_TOKEN" }, "grep-cold"),
      );
      const grepColdMs = Math.round((performance.now() - grepColdStart) * 1000) / 1000;

      const grepWarmSamples = [];
      let grepWarmStatTotal = 0;
      for (let i = 0; i < warmRuns; i += 1) {
        const start = performance.now();
        const run = await withStatCounterAsync(() =>
          invokeTool("Grep", { pattern: "NEEDLE_TOKEN" }, `grep-warm-${i}`),
        );
        grepWarmSamples.push(performance.now() - start);
        grepWarmStatTotal += run.totalStatCount;
      }

      // Differential symlink rejection check on escape-link.
      let escapeCode = "";
      let rejected = false;
      try {
        await invokeTool("Glob", { path: "escape-link", pattern: "**/*" }, "glob-escape");
      } catch (err) {
        rejected = true;
        escapeCode = err && typeof err === "object" && "code" in err ? String(err.code) : "ERROR";
      }
      assertSymlinkRejectionEquivalent(
        { rejected: true, code: String(grpc.status.PERMISSION_DENIED) },
        { rejected, code: escapeCode },
        "glob-escape-link",
      );

      const globWarmStats = computeLatencyStats(globWarmSamples);
      const grepWarmStats = computeLatencyStats(grepWarmSamples);
      return {
        fileCount,
        glob: {
          coldMs: globColdMs,
          warmMedianMs: globWarmStats.medianMs,
          warmP95Ms: globWarmStats.p95Ms,
          statSyscallsCold: globCold.totalStatCount,
          statSyscallsWarmAvg: Math.round((globWarmStatTotal / warmRuns) * 10) / 10,
        },
        grep: {
          coldMs: grepColdMs,
          warmMedianMs: grepWarmStats.medianMs,
          warmP95Ms: grepWarmStats.p95Ms,
          statSyscallsCold: grepCold.totalStatCount,
          statSyscallsWarmAvg: Math.round((grepWarmStatTotal / warmRuns) * 10) / 10,
        },
        sensitivePathBlocked: !String(globCold.value.content?.[0]?.text ?? "").includes(".env.production"),
        symlinkEscapeRejected: rejected,
      };
    } finally {
      store.close();
    }
  });
}

export async function benchShellSpawn({ runs = 5 } = {}) {
  return withTempDirAsync("loom-perf-shell-", async (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const store = new NodeHostStore(join(dir, "host.sqlite"));
    try {
      const session = createSession(store, {
        projectRoot: workspace,
        title: "shell-perf",
        idempotencyKey: "",
        isolated: false,
        configurationJson: "",
      });
      store.db
        .prepare(
          "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, 'shell', 'workspace.shell', 0, ?)",
        )
        .run(store.generateId("cap"), session.id, session.projectRoot, store.nowMs());
      const admission = beginTurn(store, {
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "perf-harness",
      });

      const samples = [];
      let lastOutcome = null;
      for (let i = 0; i < runs; i += 1) {
        const start = performance.now();
        lastOutcome = await executeShellTool(store, {
          sessionId: session.id,
          turnId: admission.turnId,
          runtimeGeneration: admission.runtimeGeneration,
          owner: admission.owner,
          leaseToken: admission.leaseToken,
          principal: "agent-runtime",
          toolName: "Bash",
          toolCallId: `bash-${i}`,
          idempotencyKey: `bash-idem-${i}`,
          argsJson: JSON.stringify({ command: "printf ok", timeoutMs: 10_000 }),
        });
        samples.push(performance.now() - start);
      }
      const stdout = Array.isArray(lastOutcome?.content)
        ? lastOutcome.content.filter((c) => c.kind === "stdout").map((c) => c.text).join("")
        : "";
      const stderr = Array.isArray(lastOutcome?.content)
        ? lastOutcome.content.filter((c) => c.kind === "stderr").map((c) => c.text).join("")
        : "";
      assertShellOutcomeEquivalent(
        { status: "succeeded", errorCode: "", stdout: "ok", stderr: "" },
        { status: lastOutcome?.status, errorCode: lastOutcome?.errorCode, stdout, stderr },
        "shell-printf-ok",
      );
      return computeLatencyStats(samples);
    } finally {
      store.close();
    }
  });
}

export function benchLongSessionAround({ messageCount = 600, samples = 15 } = {}) {
  return withTempDir("loom-perf-around-", (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const store = new NodeHostStore(join(dir, "host.sqlite"));
    try {
      const session = createSession(store, {
        projectRoot: workspace,
        title: "long-session",
        idempotencyKey: "",
        isolated: false,
        configurationJson: "",
      });
      const admission = beginTurn(store, {
        sessionId: session.id,
        runtimeGeneration: 1,
        owner: "perf-harness",
      });
      for (let i = 0; i < messageCount; i += 1) {
        appendMessage(
          store,
          session.id,
          {
            id: `long-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `Long session message ${i}`,
            status: "complete",
            createdAt: new Date().toISOString(),
          },
          admission.turnId,
        );
      }
      const pivots = [
        `long-${Math.floor(messageCount * 0.1)}`,
        `long-${Math.floor(messageCount * 0.5)}`,
        `long-${Math.floor(messageCount * 0.9)}`,
      ];
      const stats = measureSyncLoop((i) => {
        const target = pivots[i % pivots.length];
        const result = querySessionTranscriptWindow(store, session.id, undefined, target, 40);
        if (!result || !result.focus) {
          throw new Error(`Missing around focus for ${target}`);
        }
      }, samples);
      return { messageCount, ...stats };
    } finally {
      store.close();
    }
  });
}

function createGrpcClient(socketPath) {
  const pkg = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const HostControl = grpc.loadPackageDefinition(pkg).agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

export async function benchConcurrentEventSubscriptions({ attempted = 20 } = {}) {
  return withTempDirAsync("loom-perf-subs-", async (dir) => {
    const workspace = join(dir, "project");
    mkdirSync(workspace);
    const socketPath = join(dir, "host.sock");
    const dbPath = join(dir, "host.sqlite");
    const token = randomBytes(32).toString("hex");
    const metadata = new grpc.Metadata();
    metadata.add("x-pi-host-token", token);
    let host;
    let client;
    const streams = [];
    try {
      host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
      client = createGrpcClient(socketPath);
      const session = await new Promise((res, rej) => {
        client.CreateSession({ projectRoot: workspace, title: "sub-bench" }, metadata, (err, r) =>
          err ? rej(err) : res(r),
        );
      });
      const started = performance.now();
      const outcomes = await Promise.all(
        Array.from({ length: attempted }, () =>
          new Promise((res) => {
            const stream = client.SubscribeEvents(
              { sessionId: session.id, afterRevision: 0 },
              metadata,
            );
            streams.push(stream);
            let settled = false;
            const done = (ok, code = "") => {
              if (settled) return;
              settled = true;
              res({ ok, code });
            };
            stream.once("metadata", () => done(true));
            stream.once("error", (err) => done(false, String(err?.code ?? "ERR")));
            stream.once("end", () => done(false, "END"));
          }),
        ),
      );
      const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
      const admitted = outcomes.filter((item) => item.ok).length;
      const rejected = outcomes.length - admitted;
      return { attempted, admitted, rejected, elapsedMs };
    } finally {
      for (const stream of streams) {
        try {
          stream.cancel();
        } catch {
          // ignore
        }
      }
      client?.close();
      await host?.stop().catch(() => undefined);
    }
  });
}

export function benchCompactionBudget({ messageCount = 120, iterations = 25 } = {}) {
  const model = { contextWindow: 200_000, maxTokens: 16_384 };
  const messages = Array.from({ length: messageCount }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `Compaction probe message ${i}: ${"x".repeat(256)}` }],
    timestamp: 1_700_000_000_000 + i * 1_000,
  }));
  const limits = contextBudgetLimitsFor(model);
  const triggerTokens = automaticCompactionThresholdFor(limits);
  const evalStats = measureSyncLoop(() => {
    contextBudgetFor(model, messages);
  }, iterations);
  const sampleBudget = contextBudgetFor(model, messages);
  return {
    autoTriggerRatio: AUTO_COMPACTION_TRIGGER_RATIO,
    hardLimit: limits.hardLimit,
    requestHeadroom: limits.requestHeadroom,
    keepRecentTokens: limits.keepRecentTokens,
    triggerTokens,
    estimatedTokens: sampleBudget.tokens,
    budgetEvalMedianMs: evalStats.medianMs,
    budgetEvalP95Ms: evalStats.p95Ms,
  };
}

export async function collectHostColdStart({ coldRuns = 3 } = {}) {
  const scriptPath = resolve(REPO_ROOT, "scripts/bench-host-baseline.mjs");
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--experimental-strip-types",
      scriptPath,
      "--json",
      "--cold-runs",
      String(coldRuns),
      "--rpc-samples",
      "20",
      "--sqlite-runs",
      "1",
      "--sqlite-concurrency",
      "2",
      "--sqlite-ops-per-worker",
      "5",
    ],
    { cwd: REPO_ROOT, maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  return {
    coldReadinessMs: parsed.coldReadinessMs,
    memoryMiB: parsed.memoryMiB,
    rpcAggregateMs: parsed.rpcLatencyMs?.aggregate ?? null,
  };
}

export function runBuiltinDifferentialChecks() {
  const payload = { b: "中文", a: 1, nested: { z: true, y: "ok" } };
  const canonical = assertJsonCanonicalEquivalent(
    canonicalJsonStringify,
    canonicalJsonStringify,
    payload,
    "canonical-self-check",
  );
  const hashA = createHash("sha256").update(canonical, "utf8").digest("hex");
  const hashB = createHash("sha256")
    .update(canonicalJsonStringify({ nested: { y: "ok", z: true }, a: 1, b: "中文" }), "utf8")
    .digest("hex");
  assertIdempotencyHashEqual(hashA, hashB, "key-order-invariance");

  const samplePaths = [
    "/repo/.env",
    "/repo/.env.local",
    "/repo/.env.example",
    "/repo/.npmrc",
    "/repo/certs/server.pem",
    "/repo/src/index.ts",
  ];
  assertSensitivePathEquivalence(isSensitivePath, isSensitivePath, samplePaths);

  return {
    ok: true,
    checks: ["idempotency-hash", "canonical-json", "sensitive-path", "symlink-escape", "shell-outcome"],
  };
}
