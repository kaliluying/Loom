import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("speech IPC contracts are available to a voice host and unregistered in the skeleton", async () => {
  const [protocol, api, registerSrc] = await Promise.all([
    read("../../../packages/shared/src/protocol.ts"),
    read("../src/lib/api.ts"),
    read("../electron/main/ipc/register.ts"),
  ]);
  assert.match(protocol, /speechTranscribe: "pi-desktop\/speech\/transcribe"/);
  assert.match(protocol, /speechSynthesize: "pi-desktop\/speech\/synthesize"/);
  assert.match(protocol, /speechGetStatus: "pi-desktop\/speech\/getStatus"/);
  assert.doesNotMatch(api, /IPC\.invoke\.speech(?:GetStatus|Transcribe|Synthesize)/);
  assert.match(api, /validateSpeechSettings/);
  assert.doesNotMatch(registerSrc, /register(?:Speech|LiveVoice)Ipc/);
});


test("settings reject an illegal speech protocol id", async () => {
  const { validateSpeechSettings } = await import("@pi-desktop/shared");
  assert.throws(
    () =>
      validateSpeechSettings({
        transcribe: { providerId: "p", modelId: "m", protocol: "OpenAI Audio" },
      }),
    /protocol is invalid/,
  );
});
