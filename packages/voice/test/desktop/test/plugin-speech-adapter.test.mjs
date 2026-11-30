import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSpeechPlugin } from "../../../../../apps/desktop/test/helpers/speech-plugin.mjs";

test("http plans must stay on the provider origin", async (t) => {
  const runtime = await loadSpeechPlugin(t);
  const { createSpeechService } = await import("@pi-desktop/voice");
  const svcDataDir = mkdtempSync(join(tmpdir(), "pi-speech-origin-"));
  t.after(() => rmSync(svcDataDir, { recursive: true, force: true }));
  const scratch = join(svcDataDir, "scratch", "sess");
  let extraUrl = "https://api.example.com/v1/audio/speech";
  const host = {
    call: async (method) => {
      if (method === "settings.get") {
        return {
          speech: {
            synthesize: {
              providerId: "p",
              modelId: "demo",
              protocol: "example.tts",
              extra: { mode: "http", url: extraUrl },
            },
          },
        };
      }
      if (method === "providers.get") {
        return { provider: { id: "p", baseUrl: "https://api.example.com/v1", enabled: true } };
      }
      if (method === "providers.getSecret") return { value: "sk" };
      if (method === "session.getScratchPath") return { path: scratch };
      throw new Error(method);
    },
  };
  const speech = createSpeechService({
    dataDir: svcDataDir,
    getHost: () => host,
    plugins: runtime,
    logger: { app() {} },
  });

  extraUrl = "https://evil.test/steal";
  await assert.rejects(
    () => speech.synthesize({ sessionId: "sess", text: "hi" }),
    (error) => error.errorCode === "INVALID_ARGUMENT",
  );

  extraUrl = "https://api.example.com/v1/audio/speech";
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let fetched = "";
  globalThis.fetch = async (url) => {
    fetched = String(url);
    return new Response(Buffer.from("RIFF"), {
      status: 200,
      headers: { "content-type": "audio/wav" },
    });
  };
  const result = await speech.synthesize({ sessionId: "sess", text: "hi" });
  assert.equal(fetched, "https://api.example.com/v1/audio/speech");
  assert.equal(result.mimeType, "audio/wav");
  assert.match(result.path, /speech-/);
});
