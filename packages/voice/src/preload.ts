import type { IpcRenderer, IpcRendererEvent } from "electron";
import { LIVE_VOICE_CHANNELS } from "./protocol.js";
import type { LiveVoiceBridge } from "./ui/live-voice-api.js";

const invokes = new Set<string>(Object.values(LIVE_VOICE_CHANNELS.invoke));
const events = new Set<string>(Object.values(LIVE_VOICE_CHANNELS.event));
events.delete(LIVE_VOICE_CHANNELS.event.liveVoicePort);

export function createLiveVoicePreloadBridge(
  ipcRenderer: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
): LiveVoiceBridge & { onLiveVoicePort(): () => void } {
  const portChannel = LIVE_VOICE_CHANNELS.event.liveVoicePort;
  let portSubscribers = 0;
  const forwardPort = (event: IpcRendererEvent, value: unknown) => {
    const port = event.ports[0];
    if (!port || window !== window.top || !value || typeof value !== "object" ||
      !("callId" in value) || typeof value.callId !== "string" || !("nonce" in value) || typeof value.nonce !== "string") return;
    const targetOrigin = window.location.protocol === "file:" ? "*" : window.location.origin;
    window.postMessage({ kind: "pi-desktop-live-voice-port", callId: value.callId, nonce: value.nonce }, targetOrigin, [port]);
  };
  return {
    async invoke(channel, ...args) {
      if (!invokes.has(channel)) throw new Error("Live Voice invoke channel is not allowed");
      return ipcRenderer.invoke(channel, ...args);
    },
    on(channel, listener) {
      if (!events.has(channel)) throw new Error("Live Voice event channel is not allowed");
      const wrapped = (_event: IpcRendererEvent, value: unknown) => listener(value);
      ipcRenderer.on(channel, wrapped);
      return () => { ipcRenderer.removeListener(channel, wrapped); };
    },
    onLiveVoicePort() {
      if (portSubscribers++ === 0) ipcRenderer.on(portChannel, forwardPort);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        if (--portSubscribers === 0) ipcRenderer.removeListener(portChannel, forwardPort);
      };
    },
  };
}
