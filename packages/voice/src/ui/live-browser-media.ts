import { liveError } from "./live-voice-api.js";

const ICE_GATHER_TIMEOUT_MS = 10_000;

export function requestMicrophone(deviceId: string | null): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) return Promise.reject(liveError("LIVE_MEDIA_UNSUPPORTED"));
  return navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });
}

export function abortableMicrophone(promise: Promise<MediaStream>, signal: AbortSignal): Promise<MediaStream> {
  return new Promise<MediaStream>((resolve, reject) => {
    const onAbort = () => reject(liveError("LIVE_STALE_CALL"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((stream) => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        stopStream(stream);
        reject(liveError("LIVE_STALE_CALL"));
      } else resolve(stream);
    }, (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    if (signal.aborted) onAbort();
  });
}

export function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "name" in error && error.name === "NotAllowedError") return "LIVE_MICROPHONE_DENIED";
  if (error && typeof error === "object" && "name" in error && ["NotFoundError", "NotReadableError", "OverconstrainedError"].includes(String(error.name))) {
    return "LIVE_MICROPHONE_UNAVAILABLE";
  }
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : error && typeof error === "object" && "errorCode" in error && typeof error.errorCode === "string"
      ? error.errorCode
      : "LIVE_NETWORK_ERROR";
}

export async function waitForIceGathering(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === "complete") return;
  await waitEvent(peer, "icegatheringstatechange", () => peer.iceGatheringState === "complete", signal, ICE_GATHER_TIMEOUT_MS);
}

export async function waitForPeerConnection(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.connectionState === "connected") return;
  if (signal.aborted) throw liveError("LIVE_STALE_CALL");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(liveError("LIVE_TIMEOUT")), 15_000);
    const onChange = () => {
      if (peer.connectionState === "connected") finish();
      else if (peer.connectionState === "failed" || peer.connectionState === "closed") finish(liveError("LIVE_NETWORK_ERROR"));
    };
    const onAbort = () => finish(liveError("LIVE_STALE_CALL"));
    const finish = (error?: Error) => {
      clearTimeout(timer);
      peer.removeEventListener("connectionstatechange", onChange);
      signal.removeEventListener("abort", onAbort);
      error ? reject(error) : resolve();
    };
    peer.addEventListener("connectionstatechange", onChange);
    signal.addEventListener("abort", onAbort, { once: true });
    onChange();
  });
}

export async function waitForDataChannel(channel: RTCDataChannel, signal: AbortSignal): Promise<void> {
  if (channel.readyState === "open") return;
  if (signal.aborted) throw liveError("LIVE_STALE_CALL");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(liveError("LIVE_TIMEOUT")), 15_000);
    const onOpen = () => finish();
    const onError = () => finish(liveError("LIVE_NETWORK_ERROR"));
    const onClose = () => finish(liveError("LIVE_NETWORK_ERROR"));
    const onAbort = () => finish(liveError("LIVE_STALE_CALL"));
    const finish = (error?: Error) => {
      clearTimeout(timer);
      channel.removeEventListener("open", onOpen);
      channel.removeEventListener("error", onError);
      channel.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
      error ? reject(error) : resolve();
    };
    channel.addEventListener("open", onOpen, { once: true });
    channel.addEventListener("error", onError, { once: true });
    channel.addEventListener("close", onClose, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    if (channel.readyState === "open") finish();
  });
}

function waitEvent<T extends EventTarget>(target: T, name: string, predicate: () => boolean, signal: AbortSignal, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(liveError("LIVE_TIMEOUT")), timeoutMs);
    const onEvent = () => { if (predicate()) finish(); };
    const onAbort = () => finish(liveError("LIVE_STALE_CALL"));
    const finish = (error?: Error) => {
      clearTimeout(timer);
      target.removeEventListener(name, onEvent);
      signal.removeEventListener("abort", onAbort);
      error ? reject(error) : resolve();
    };
    target.addEventListener(name, onEvent);
    signal.addEventListener("abort", onAbort, { once: true });
    onEvent();
  });
}
