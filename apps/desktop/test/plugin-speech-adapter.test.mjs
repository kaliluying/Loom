import assert from "node:assert/strict";
import test from "node:test";
import { loadSpeechPlugin, PLUGIN_ID } from "./helpers/speech-plugin.mjs";

test("a plugin can register a speech adapter and handle synthesis", async (t) => {
  const runtime = await loadSpeechPlugin(t);
  const listed = runtime.listSpeechAdapters();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, "example.tts");
  assert.deepEqual(listed[0].roles, ["synthesize"]);
  const reply = await runtime.runSpeechAdapter(
    { role: "synthesize", binding: { protocol: "example.tts" } },
    { modelId: "demo" },
  );
  assert.equal(reply.kind, "audio");
  assert.equal(Buffer.from(reply.data, "base64").toString(), "RIFF");
});

test("built-in protocol ids stay reserved", async (t) => {
  const runtime = await loadSpeechPlugin(t);
  const answer = await runtime.invokePanelBridge(PLUGIN_ID, "reserved");
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "CONFLICT");
});

test("unload drops the adapter", async (t) => {
  const runtime = await loadSpeechPlugin(t);
  await runtime.unload(PLUGIN_ID);
  assert.equal(runtime.listSpeechAdapters().length, 0);
});

test("http plans require a parseable call", async (t) => {
  const runtime = await loadSpeechPlugin(t);
  const reply = await runtime.runSpeechAdapter(
    { role: "synthesize", binding: { protocol: "example.tts" } },
    { modelId: "demo", extra: { mode: "http", url: "https://api.example.com/v1/audio/speech" } },
  );
  assert.equal(reply.kind, "http");
  assert.equal(reply.call.url, "https://api.example.com/v1/audio/speech");
  await assert.rejects(
    () =>
      runtime.runSpeechAdapter(
        { role: "synthesize", binding: { protocol: "example.tts" } },
        { modelId: "demo", extra: { mode: "http", url: "https://evil.test/x", parse: "nope" } },
      ),
    (error) => error.code === "INVALID_ARGUMENT",
  );
});
