import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const hostProcessEntry = fileURLToPath(new URL("../../electron/main/plugin-host-process.mjs", import.meta.url));
register(new URL("./ts-import-hooks.mjs", import.meta.url));

const dataDir = mkdtempSync(join(tmpdir(), "pi-speech-data-"));
process.env.PI_DESKTOP_DATA_DIR = dataDir;
test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const { PluginRuntime } = await import("../../electron/main/plugin-runtime.ts");

export const PLUGIN_ID = "com.example.speech";

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

function writePlugin(t, { permissions, main }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-speech-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: PLUGIN_ID,
      name: "Speech Plugin",
      version: "0.0.1",
      main: "main.js",
      permissions,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), main, "utf8");
  return dir;
}

function createRuntime(t) {
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  return runtime;
}

const REGISTER_MAIN = `
  module.exports = {
    async onLoad() {
      await pi.speech.registerAdapter({
        protocol: "example.tts",
        label: "Example TTS",
        roles: ["synthesize"],
        handle: async (input) => {
          if (input.role !== "synthesize") throw Object.assign(new Error("no"), { code: "SPEECH_PROTOCOL_UNSUPPORTED" });
          if (input.extra?.mode === "http") {
            return { kind: "http", call: { url: input.extra.url, parse: input.extra.parse || "bytes" } };
          }
          return { kind: "audio", mimeType: "audio/wav", data: Buffer.from("RIFF").toString("base64") };
        },
      });
    },
    async onPanelInvoke(channel) {
      if (channel === "reserved") {
        try {
          await pi.speech.registerAdapter({
            protocol: "openai_audio",
            label: "Nope",
            roles: ["transcribe"],
            handle: async () => ({ kind: "text", text: "x" }),
          });
          return { ok: true };
        } catch (error) {
          return { ok: false, code: error.code, message: String(error.message) };
        }
      }
      return { ok: true };
    },
  };
`;

export async function loadSpeechPlugin(t) {
  const runtime = createRuntime(t);
  await runtime.loadFromPath(writePlugin(t, { permissions: ["speech.adapter.register"], main: REGISTER_MAIN }));
  return runtime;
}
