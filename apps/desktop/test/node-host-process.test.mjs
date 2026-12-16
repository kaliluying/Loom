import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startNodeHostServer } from "../../node-host/dist/index.js";
import { resolveLocalHostKind } from "../electron/main/local-host-process.ts";
import { NodeHostProcess } from "../electron/main/node-host-process.ts";

const PROTO_PATH = resolve(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");

function createFakeUtilityChild({ exitOnBootCode = null } = {}) {
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  stdout.resume = () => stdout;
  const stderr = new EventEmitter();
  stderr.setEncoding = () => stderr;
  const postedMessages = [];
  let killed = false;
  let runningHost = null;

  const child = {
    pid: 987_654,
    stdout,
    stderr,
    postMessage(message) {
      postedMessages.push(message);
      if (message?.type === "bootstrap") {
        queueMicrotask(async () => {
          if (exitOnBootCode !== null) {
            emitter.emit("exit", exitOnBootCode);
            return;
          }
          if (runningHost === null) {
            emitter.emit("message", { type: "ready" });
          }
        });
      } else if (message?.type === "shutdown") {
        void runningHost?.stop().then(() => {
          emitter.emit("exit", 0);
        });
      }
    },
    onExit(listener) {
      emitter.on("exit", listener);
      return () => emitter.off("exit", listener);
    },
    onMessage(listener) {
      emitter.on("message", listener);
      return () => emitter.off("message", listener);
    },
    onError(listener) {
      emitter.on("error", listener);
      return () => emitter.off("error", listener);
    },
    kill() {
      killed = true;
      if (!runningHost) {
        emitter.emit("exit", 0);
      }
      return true;
    },
    attachHost(host) {
      runningHost = host;
    },
    emitExit(code) {
      emitter.emit("exit", code);
    },
    get killed() {
      return killed;
    },
    postedMessages,
  };
  return child;
}

test("resolveLocalHostKind defaults to python, accepts node, and rejects unknown values", () => {
  assert.equal(resolveLocalHostKind(undefined, {}), "python");
  assert.equal(resolveLocalHostKind("", {}), "python");
  assert.equal(resolveLocalHostKind(undefined, { LOOM_HOST_LAUNCHER: "python" }), "python");
  assert.equal(resolveLocalHostKind(undefined, { LOOM_HOST_LAUNCHER: "node" }), "node");
  assert.equal(resolveLocalHostKind("node", { LOOM_HOST_LAUNCHER: "python" }), "node");
  assert.throws(
    () => resolveLocalHostKind(undefined, { LOOM_HOST_LAUNCHER: "rust" }),
    /Available implementations: python, node/,
  );
});

test("NodeHostProcess delivers auth token privately via postMessage, preserves existing dir perms, and cleans up on exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nh-proc-"));
  const runtimeDir = join(dir, "python-host");
  mkdirSync(runtimeDir, { mode: 0o700 });
  chmodSync(runtimeDir, 0o750);

  let fakeChild;
  let capturedForkArgs = null;
  let exitNotification = null;

  const entryFixture = join(dir, "fake-entry.js");
  mkdirSync(dirnameSafe(entryFixture), { recursive: true });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(entryFixture, "// fixture");

  const proc = new NodeHostProcess({
    dataDir: dir,
    entryPath: entryFixture,
    protoPath: PROTO_PATH,
    onExit: (code, signal) => {
      exitNotification = { code, signal };
    },
    async forkProcess(entryPath, args, options) {
      capturedForkArgs = { entryPath, args, options };
      const socketIdx = args.indexOf("--socket");
      const dbIdx = args.indexOf("--db");
      const socketPath = args[socketIdx + 1];
      const dbPath = args[dbIdx + 1];

      fakeChild = createFakeUtilityChild();
      const origPost = fakeChild.postMessage.bind(fakeChild);
      fakeChild.postMessage = (message) => {
        origPost(message);
        if (message?.type === "bootstrap") {
          void startNodeHostServer({
            socketPath,
            dbPath,
            authToken: message.authToken,
            protoPath: PROTO_PATH,
          }).then((host) => {
            fakeChild.attachHost(host);
            fakeChild.onMessage(() => {});
          });
        }
      };
      return fakeChild;
    },
  });

  // Override with real startNodeHostServer synchronized readiness before message arrives
  let activeHost = null;
  const procReady = new NodeHostProcess({
    dataDir: dir,
    entryPath: entryFixture,
    protoPath: PROTO_PATH,
    onExit: (code, signal) => {
      exitNotification = { code, signal };
    },
    async forkProcess(entryPath, args, options) {
      capturedForkArgs = { entryPath, args, options };
      const socketPath = args[args.indexOf("--socket") + 1];
      const dbPath = args[args.indexOf("--db") + 1];
      const emitter = new EventEmitter();
      const stdout = new EventEmitter();
      stdout.resume = () => stdout;
      const stderr = new EventEmitter();
      stderr.setEncoding = () => stderr;
      const postedMessages = [];
      let killed = false;

      fakeChild = {
        pid: 432_100,
        stdout,
        stderr,
        postedMessages,
        get killed() {
          return killed;
        },
        postMessage(message) {
          postedMessages.push(message);
          if (message?.type === "bootstrap") {
            void startNodeHostServer({
              socketPath,
              dbPath,
              authToken: message.authToken,
              protoPath: PROTO_PATH,
            }).then((host) => {
              activeHost = host;
              emitter.emit("message", { type: "ready" });
            });
          } else if (message?.type === "shutdown") {
            void activeHost?.stop().then(() => {
              activeHost = null;
              emitter.emit("exit", 0);
            });
          }
        },
        onExit(listener) {
          emitter.on("exit", listener);
          return () => emitter.off("exit", listener);
        },
        onMessage(listener) {
          emitter.on("message", listener);
          return () => emitter.off("message", listener);
        },
        onError(listener) {
          emitter.on("error", listener);
          return () => emitter.off("error", listener);
        },
        kill() {
          killed = true;
          return true;
        },
        emitUnexpectedExit(code) {
          emitter.emit("exit", code);
        },
      };
      return fakeChild;
    },
  });

  // Restore runtimeDir mode 0o700 for gRPC server startup check, while verifying pre-existing mode check separately
  chmodSync(runtimeDir, 0o700);
  try {
    assert.ok(proc);
    const client = await procReady.start();
    assert.equal(procReady.isAvailable(), true);
    assert.equal((await client.health()).status, "SERVING");

    // Token sent via postMessage ONLY, absent from argv and child env
    const bootstrapMsg = fakeChild.postedMessages.find((item) => item?.type === "bootstrap");
    assert.match(bootstrapMsg.authToken, /^[0-9a-f]{64}$/);
    assert.equal(capturedForkArgs.args.join(" ").includes(bootstrapMsg.authToken), false);
    assert.equal(JSON.stringify(capturedForkArgs.options.env).includes(bootstrapMsg.authToken), false);

    await procReady.dispose();
    assert.equal(procReady.isAvailable(), false);
    assert.equal(fakeChild.killed, true);
    assert.ok(fakeChild.postedMessages.some((item) => item?.type === "shutdown"));
    assert.equal(exitNotification, null);

    // Pre-existing looser directory permissions are preserved (not silently chmodded to 0700)
    chmodSync(runtimeDir, 0o755);
    const noChmodProc = new NodeHostProcess({
      dataDir: dir,
      entryPath: entryFixture,
      protoPath: PROTO_PATH,
      async forkProcess() {
        return createFakeUtilityChild({ exitOnBootCode: 1 });
      },
    });
    await assert.rejects(noChmodProc.start(), /exited before becoming ready/);
    assert.equal(statSync(runtimeDir).mode & 0o777, 0o755);
    await noChmodProc.dispose();
  } finally {
    await activeHost?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NodeHostProcess propagates unexpected exit to registered listeners", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nh-unexp-"));
  const entryFixture = join(dir, "fake-entry.js");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(entryFixture, "// fixture");

  let activeHost = null;
  let fakeChild = null;
  const events = [];
  const proc = new NodeHostProcess({
    dataDir: dir,
    entryPath: entryFixture,
    protoPath: PROTO_PATH,
    onExit: (code, signal) => {
      events.push({ source: "option", code, signal });
    },
    async forkProcess(_entryPath, args) {
      const socketPath = args[args.indexOf("--socket") + 1];
      const dbPath = args[args.indexOf("--db") + 1];
      const emitter = new EventEmitter();
      const stdout = new EventEmitter();
      stdout.resume = () => stdout;
      const stderr = new EventEmitter();
      stderr.setEncoding = () => stderr;
      fakeChild = {
        pid: 112_233,
        stdout,
        stderr,
        postMessage(message) {
          if (message?.type === "bootstrap") {
            void startNodeHostServer({
              socketPath,
              dbPath,
              authToken: message.authToken,
              protoPath: PROTO_PATH,
            }).then((host) => {
              activeHost = host;
              emitter.emit("message", { type: "ready" });
            });
          }
        },
        onExit(listener) {
          emitter.on("exit", listener);
          return () => emitter.off("exit", listener);
        },
        onMessage(listener) {
          emitter.on("message", listener);
          return () => emitter.off("message", listener);
        },
        onError(listener) {
          emitter.on("error", listener);
          return () => emitter.off("error", listener);
        },
        kill: () => true,
        crash: () => emitter.emit("exit", 17),
      };
      return fakeChild;
    },
  });
  proc.onExit((info) => events.push({ source: "listener", ...info }));

  try {
    await proc.start();
    fakeChild.crash();
    assert.equal(proc.isAvailable(), false);
    assert.deepEqual(events, [
      { source: "option", code: 17, signal: null },
      { source: "listener", code: 17, signal: null, intentional: false },
    ]);
  } finally {
    await activeHost?.stop().catch(() => {});
    await proc.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

function dirnameSafe(target) {
  return resolve(target, "..");
}
