import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const archive = process.argv[2];
if (!archive) throw new Error("Usage: test:standalone <path-to-voice.tgz>");
const require = createRequire(import.meta.url);
const consumer = await realpath(await mkdtemp(join(tmpdir(), "pi-voice-consumer-")));
try {
  const workspace = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  await writeFile(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module", main: "bootstrap.cjs" }));
  execFileSync("npm", [
    "install", "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund",
    resolve(archive), `react@${workspace.devDependencies.react}`,
  ], { cwd: consumer, stdio: "inherit", timeout: 60_000 });
  const installed = createRequire(join(consumer, "package.json"));
  assert.deepEqual(await readdir(join(consumer, "node_modules/@pi-desktop")), ["voice"]);
  const manifest = JSON.parse(await readFile(join(consumer, "node_modules/@pi-desktop/voice/package.json"), "utf8"));
  assert.notEqual(manifest.private, true, "the generated archive can be distributed independently of the private workspace");
  await cp(new URL("../test/standalone/", import.meta.url), consumer, { recursive: true });
  const tsc = require.resolve("typescript/bin/tsc");
  const typecheck = [tsc, "--strict", "--target", "es2022", "--module", "nodenext", "--declaration", "--emitDeclarationOnly"];
  const compiler = { cwd: consumer, stdio: "inherit", timeout: 30_000 };
  execFileSync(process.execPath, [...typecheck, "ui-types.mts"], compiler);

  // Use the provisioned Electron peer and binary while keeping the voice installation independent.
  const electron = require.resolve("electron/package.json");
  await symlink(dirname(electron), join(consumer, "node_modules/electron"), "junction");
  for (const asset of ["voice.css", "live-voice-widget.css", "pcm-worklet.js"]) {
    await copyFile(installed.resolve(`@pi-desktop/voice/${asset}`), join(consumer, asset));
  }
  execFileSync(process.execPath, [...typecheck, "types.mts"], compiler);
  const bundle = { absWorkingDir: consumer, bundle: true };
  await Promise.all([
    build({ ...bundle, entryPoints: ["renderer.mjs"], outfile: "renderer.js", platform: "browser", format: "iife" }),
    build({ ...bundle, entryPoints: ["preload.mjs"], outfile: "preload.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  ]);
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(await realpath(resolveElectronBinary(root).electronBinary), [consumer], {
    cwd: consumer, env, stdio: "inherit", timeout: 30_000,
  });
} finally {
  await rm(consumer, { recursive: true, force: true });
}
