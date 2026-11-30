import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { LIVE_VOICE_CHANNELS } from "@pi-desktop/voice/protocol";
import { createSpeechService } from "@pi-desktop/voice";
import { VoiceService } from "@pi-desktop/voice/dictation";
import { LiveAuthResolver, LiveCallService, liveWorkUnselectedSessionId, MicrophoneLeaseRegistry, installLiveMicrophonePermissionHandlers, liveOwnerFrame, registerLiveVoiceIpc } from "@pi-desktop/voice/live";
import { createLivePcmBridge, createLiveVoiceWidget } from "@pi-desktop/voice/live/electron";

async function checkWidgetRedirect(window, htmlPath, call) {
  let markRedirect;
  const redirected = new Promise((resolve) => { markRedirect = resolve; });
  const server = createServer((request, response) => {
    if (request.url === "/voice?surface=live-voice-widget") {
      response.writeHead(302, { location: "/untrusted" });
    } else {
      markRedirect("followed");
      response.writeHead(200, { "content-type": "text/html" });
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const widget = createLiveVoiceWidget({
    dataDir: app.getPath("userData"),
    preloadPath: join(import.meta.dirname, "preload.cjs"),
    rendererTarget: { htmlPath, devUrl: `http://127.0.0.1:${server.address().port}/voice` },
    getMainWindow: () => window,
    suppressSystemMenu() {},
    async safeOpenExternal() { throw new Error("Unexpected external link"); },
    log: () => markRedirect("blocked"),
  });
  try {
    widget.publish(call);
    assert.equal(await redirected, "blocked");
  } finally {
    widget.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.setPath("userData", join(import.meta.dirname, "profile"));
await app.whenReady();
try {
  const window = new BrowserWindow({ show: false, webPreferences: { preload: join(import.meta.dirname, "preload.cjs"), sandbox: true, contextIsolation: true } });
  const rendererTarget = { htmlPath: join(import.meta.dirname, "index.html") };
  const dictation = new VoiceService(join(app.getPath("userData"), "models"), () => window);
  assert.equal(dictation.getSettings().enabled, false);
  await dictation.deleteModel("fixture-unknown-model");
  assert.ok(dictation.getModels().length > 0);
  dictation.dispose();
  const speech = createSpeechService({
    dataDir: app.getPath("userData"),
    getHost: () => ({ call: async () => ({}) }),
    plugins: { listSpeechAdapters: () => [], getSpeechAdapter: () => undefined, runSpeechAdapter() { throw new Error("Unexpected plugin call"); } },
    logger: { app() {} },
  });
  assert.equal((await speech.status()).transcribe.configured, false);
  assert.equal(liveWorkUnselectedSessionId("fixture"), "live-work-unselected:fixture");

  const binding = { id: "test-live", adapterId: "openai-realtime", providerId: "fixture", voice: "alloy", modelId: "fixture", wireProfile: "realtime-ga" };
  const provider = { id: binding.providerId, name: "Fixture", vendorKey: "openai", authKind: "api_key", enabled: true, hasSecret: true, baseUrl: "https://fixture.invalid" };
  const lease = new MicrophoneLeaseRegistry(() => false);
  const resolveFrame = (owner) => liveOwnerFrame(window, owner, rendererTarget);
  const { invoke, event } = LIVE_VOICE_CHANNELS;
  let adapterClosed = false;
  const service = new LiveCallService({
    loadSettings: async () => ({ liveVoice: { enabled: true, selectedBindingId: binding.id, bindings: [binding] } }),
    socketGuard: { async assertPublicUrl() { throw new Error("Unexpected provider connection"); } },
    authResolver: new LiveAuthResolver({
      async callHost(method) {
        if (method === "providers.get") return { provider };
        if (method === "providers.getSecret") return { value: "fixture" };
        throw new Error("Unexpected host request");
      },
      vendorOAuth: { async resolveAuth() { throw new Error("Unexpected OAuth request"); } },
    }),
    createAdapter: () => ({
      adapterId: "openai-realtime",
      mediaKind: "pcm",
      async connect() { return {}; },
      async close() { adapterClosed = true; },
    }),
    createPcmBridge: ({ owner, ...options }) => {
      const ownerFrame = resolveFrame(owner);
      assert.ok(ownerFrame);
      return createLivePcmBridge({ ...options, ownerFrame });
    },
    ownerAlive: (owner) => Boolean(resolveFrame(owner)),
    acquireMicrophone: (callId) => lease.acquire("live", callId),
    sendView: (owner, value) => resolveFrame(owner)?.send(event.liveVoiceChanged, value),
    sendControl: (owner, value) => resolveFrame(owner)?.send(event.liveVoiceControl, value),
    sendTranscript: (owner, value) => resolveFrame(owner)?.send(event.liveVoiceTranscript, value),
  });
  const revokeMedia = installLiveMicrophonePermissionHandlers({
    targetSession: window.webContents.session,
    getMainWindow: () => window,
    rendererTarget,
    hasReservation: (owner) => service.hasMicrophoneReservation(owner),
  });
  const unregister = registerLiveVoiceIpc({
    ipcMain,
    service,
    getMainWindow: () => window,
    rendererTarget,
  });

  await window.loadFile(rendererTarget.htmlPath);
  assert.equal(await window.webContents.executeJavaScript("window.voiceTest()"), "ended");
  assert.equal(adapterClosed, true);
  assert.equal(lease.isHeld(), false);
  await checkWidgetRedirect(window, rendererTarget.htmlPath, (await service.status()).call);
  await window.loadFile(rendererTarget.htmlPath, { hash: "untrusted" });
  const rejected = await window.webContents.executeJavaScript(`window.piDesktop.invoke(${JSON.stringify(invoke.liveVoiceStatus)})`);
  assert.equal(rejected.error.code, "LIVE_INVALID_OWNER");

  await window.loadFile(rendererTarget.htmlPath);
  adapterClosed = false;
  assert.equal(await window.webContents.executeJavaScript("window.voiceTest(false)"), "connected");
  assert.equal(lease.isHeld(), true);
  await unregister();
  assert.equal(await window.webContents.executeJavaScript("window.verifyVoiceReleased()"), true);
  assert.equal(adapterClosed, true);
  assert.equal(lease.isHeld(), false);
  assert.equal((await service.status()).call.mediaRelease, "confirmed");
  await assert.rejects(window.webContents.executeJavaScript(`window.piDesktop.invoke(${JSON.stringify(invoke.liveVoiceStatus)})`), /No handler registered/);
  revokeMedia();
  console.log("Standalone Voice archive passed Electron IPC, PCM audio, renderer assets, and teardown checks");
  app.exit(0);
} catch (error) {
  console.error(error);
  app.exit(1);
}
