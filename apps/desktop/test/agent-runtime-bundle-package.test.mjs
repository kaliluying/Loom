import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  bundleAgentRuntime,
  writeBundlePackageManifest,
} from "../../../packages/agent-runtime/scripts/bundle.mjs";

// The consolidated ESM output keeps sidecar.js as a single entry alongside
// worker scripts and WASM assets under chunks/. Electron packaging copies the
// complete dist-bundle directory, including its module-type marker.
const desktopPackageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const agentRuntimePackageJson = JSON.parse(
  await readFile(
    new URL("../../../packages/agent-runtime/package.json", import.meta.url),
    "utf8",
  ),
);
const bundleScript = agentRuntimePackageJson.scripts.bundle ?? "";
const bundleSource = await readFile(
  new URL("../../../packages/agent-runtime/scripts/bundle.mjs", import.meta.url),
  "utf8",
);

test("desktop packaging ships the whole agent-runtime dist-bundle directory", () => {
  const entry = desktopPackageJson.build.extraResources.find(
    (resource) => resource.to === "agent-runtime",
  );

  assert.deepEqual(
    entry,
    {
      from: "../../packages/agent-runtime/dist-bundle",
      to: "agent-runtime",
    },
    "extraResources must copy the entry, package marker, and chunks to resources/agent-runtime",
  );
});

test("agent-runtime bundle uses a slim ESM sidecar entry with compact lazy chunks and worker assets", () => {
  assert.equal(bundleScript, "node scripts/bundle.mjs");
  assert.match(bundleSource, /splitting:\s*false/);
  assert.match(bundleSource, /outdir:\s*stagingDir/);
  assert.match(bundleSource, /entryNames:\s*"sidecar"/);
  assert.match(bundleSource, /format:\s*"esm"/);
  assert.match(bundleSource, /createRequire as __piCreateRequire/);
  assert.match(bundleSource, /rename\(stagingDir, outputDir\)/);
  assert.match(bundleSource, /bundleLazySidecarChunks\(stagingDir\)/);
  assert.match(bundleSource, /bundleImageResizeAssets\(stagingDir\)/);
  assert.match(bundleSource, /bundleCodemodeAssets\(stagingDir\)/);
});

test("agent-runtime bundle declares the bundled-Node flag for the extension loader", () => {
  assert.match(
    bundleSource,
    /define:\s*\{\s*PI_BUNDLED_NODE:\s*"true"\s*\}/,
    "bundle must define PI_BUNDLED_NODE for packaged native Pi extensions",
  );
});

test("the bundle manifest helper produces a package.json Node treats as ESM", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "pi-agent-runtime-bundle-"));
  try {
    const bundleDir = join(workDir, "dist-bundle");
    await mkdir(bundleDir, { recursive: true });
    await writeBundlePackageManifest(bundleDir);

    const written = JSON.parse(await readFile(join(bundleDir, "package.json"), "utf8"));
    assert.equal(
      written.type,
      "module",
      'dist-bundle/package.json must declare {"type":"module"} for the entry and chunks',
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test(
  "split sidecar starts outside node_modules and loads native session chunks on demand",
  { timeout: 60_000 },
  async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pi-agent-runtime-sidecar-"));
    const bundleDir = join(workDir, "resources", "agent-runtime");
    let child;
    try {
      await mkdir(join(bundleDir, "chunks"), { recursive: true });
      await writeFile(join(bundleDir, "chunks", "stale.js"), "stale build output");
      await bundleAgentRuntime(bundleDir);
      assert.equal(
        (await readdir(join(bundleDir, "chunks"))).includes("stale.js"),
        false,
        "replacing a bundle must not ship stale chunks from an earlier build",
      );
      const sidecarSource = await readFile(join(bundleDir, "sidecar.js"), "utf8");
      const sidecarBytes = Buffer.byteLength(sidecarSource);
      assert.ok(sidecarBytes > 0, "slim sidecar entry must be non-empty");
      assert.ok(
        sidecarBytes < 1024 * 1024,
        `sidecar entry must stay under 1 MiB for fast cold start (got ${sidecarBytes} bytes)`,
      );
      const chunkFiles = (await readdir(join(bundleDir, "chunks"))).sort();
      const jsChunkFiles = chunkFiles.filter((name) => name.endsWith(".js"));
      const wasmChunkFiles = chunkFiles.filter((name) => name.endsWith(".wasm"));
      assert.deepEqual(
        jsChunkFiles,
        [
          "codemode-worker.js",
          "image-resize-worker.js",
          "native-pi-session.js",
          "runtime.js",
        ],
        "dist-bundle must consolidate into 5 JS bundles (sidecar + 2 lazy chunks + 2 workers)",
      );
      assert.deepEqual(
        wasmChunkFiles,
        ["photon_rs_bg.wasm", "quickjs.wasm"],
        "dist-bundle must ship both WASM assets alongside worker scripts",
      );

      const childEnv = {
        ...process.env,
        HOME: workDir,
        USERPROFILE: workDir,
        TMPDIR: workDir,
      };
      delete childEnv.NODE_PATH;
      delete childEnv.LOOM_PROXY_JSON;
      child = spawn(process.execPath, [join(bundleDir, "sidecar.js")], {
        cwd: workDir,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const received = new Map();
      const result = await new Promise((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        let closed = false;
        let exitCode;
        let settled = false;
        const fail = (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        };
        const timer = setTimeout(() => {
          child.kill();
          fail(new Error(`sidecar bundle smoke timed out: ${stderr}`));
        }, 30_000);
        const finish = () => {
          if (settled || !closed || received.size !== 2) return;
          settled = true;
          clearTimeout(timer);
          resolve({ exitCode, stderr });
        };

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          const lines = stdout.split("\n");
          stdout = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            const message = JSON.parse(line);
            received.set(message.id, message);
          }
          finish();
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          fail(error);
        });
        child.on("close", (code) => {
          exitCode = code;
          closed = true;
          if (received.size !== 2) {
            fail(new Error(`sidecar closed before both responses arrived: ${stderr}`));
            return;
          }
          finish();
        });
        child.stdin.end(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sidecar.health", params: {} })}\n` +
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "native.session.list", params: {} })}\n`,
        );
      });

      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(received.get(1)?.result, { ok: true, runtimes: 0 });
      assert.deepEqual(received.get(2)?.result?.sessions, []);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise((resolve) => child.once("close", resolve));
        child.kill();
        await closed;
      }
      await rm(workDir, { recursive: true, force: true });
    }
  },
);
