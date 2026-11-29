import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { createLiveVoicePreloadBridge } from "./preload.js";
import { LIVE_VOICE_CHANNELS } from "./protocol.js";

afterEach(() => vi.unstubAllGlobals());

it("forwards each PCM port once while any subscriber is active", () => {
  const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn() });
  const page = { location: { protocol: "http:", origin: "http://localhost:5173" }, postMessage: vi.fn() };
  vi.stubGlobal("window", { ...page, get top() { return window; } });
  const bridge = createLiveVoicePreloadBridge(ipc);
  const first = bridge.onLiveVoicePort();
  const second = bridge.onLiveVoicePort();
  const channel = LIVE_VOICE_CHANNELS.event.liveVoicePort;
  const payload = { callId: "call-a", nonce: "nonce-a" };
  const port = {};
  const send = () => ipc.emit(channel, { ports: [port] }, payload);

  send();
  expect(page.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: "pi-desktop-live-voice-port", ...payload }, page.location.origin, [port]);
  first();
  first();
  send();
  expect(page.postMessage).toHaveBeenCalledTimes(2);
  second();
  expect(ipc.listenerCount(channel)).toBe(0);
});
