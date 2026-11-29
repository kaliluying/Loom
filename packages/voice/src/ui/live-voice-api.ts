import { LIVE_VOICE_CHANNELS } from "../protocol.js";
import type {
  LiveConnectRequest,
  LiveConnectResult,
  LiveControlEvent,
  LiveDelegationRequest,
  LiveEndRequest,
  LiveMediaReport,
  LivePlaybackCursor,
  LivePrepareRequest,
  LivePreparedCall,
  LiveStatus,
  LiveTranscriptEvent,
  LiveWorkCancelQueuedOperationResult,
  LiveWorkStopOperationResult,
  LiveVoiceWidgetAction,
} from "@pi-desktop/shared";
import type { LiveCallView } from "@pi-desktop/shared";

export type LiveVoiceBridge = {
  invoke<T>(channel: string, ...args: unknown[]): Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; retriable?: boolean } }>;
  on(channel: string, listener: (value: unknown) => void): () => void;
};

export let bridgeReader: () => LiveVoiceBridge | null = () => {
  const renderer = typeof window === "undefined" ? globalThis : window;
  return (renderer as { piDesktop?: LiveVoiceBridge }).piDesktop ?? null;
};

export function setLiveVoiceBridgeReader(reader: () => LiveVoiceBridge | null): void {
  bridgeReader = reader;
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const bridge = bridgeReader();
  if (!bridge) throw liveError("LIVE_INVALID_OWNER", "Live Voice bridge unavailable");
  const result = await bridge.invoke<T>(channel, ...args);
  if (!result.ok) {
    throw liveError(result.error.code, result.error.message, result.error.retriable === true);
  }
  return result.data;
}

export const liveVoiceApi = {
  status: () => invoke<LiveStatus>(LIVE_VOICE_CHANNELS.invoke.liveVoiceStatus),
  prepare: (request: LivePrepareRequest) => invoke<LivePreparedCall>(LIVE_VOICE_CHANNELS.invoke.liveVoicePrepare, request),
  connect: (request: LiveConnectRequest) => invoke<LiveConnectResult>(LIVE_VOICE_CHANNELS.invoke.liveVoiceConnect, request),
  setMuted: (request: { callId: string; muted: boolean; captureEpoch: number }) => invoke<LiveCallView>(LIVE_VOICE_CHANNELS.invoke.liveVoiceSetMuted, request),
  reportMedia: (report: LiveMediaReport) => invoke<LiveCallView>(LIVE_VOICE_CHANNELS.invoke.liveVoiceReportMedia, report),
  reportPlayback: (input: { callId: string; cursors: LivePlaybackCursor[] }) => invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceReportPlayback, input),
  reportDelegation: (request: LiveDelegationRequest) => invoke<{ accepted: boolean }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceReportDelegation, request),
  reportControlApplied: (input: { callId: string; actionId: string; applied: boolean; errorCode?: string }) => invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceReportControlApplied, input),
  end: (request: LiveEndRequest) => invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceEnd, request),
  heartbeat: (callId: string) => invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceHeartbeat, { callId }),
  resolveWorkSelection: (input: { callId: string; selectionRef: string }) => invoke<
    | { kind: "session"; sessionId: string }
    | { kind: "project"; projectPath: string }
  >(LIVE_VOICE_CHANNELS.invoke.liveVoiceResolveWorkSelection, input),
  stopWorkOperation: (input: { callId: string; operationId: string }) => invoke<LiveWorkStopOperationResult>(LIVE_VOICE_CHANNELS.invoke.liveVoiceStopWorkOperation, input),
  cancelQueuedWorkOperation: (input: { callId: string; operationId: string }) => invoke<LiveWorkCancelQueuedOperationResult>(LIVE_VOICE_CHANNELS.invoke.liveVoiceCancelQueuedOperation, input),
  // The docked widget window: main pushes the owner's call view in, and the
  // widget asks the owner frame (through main) to run the actions it owns.
  setWidgetPresentation: (input: { visible: boolean; width: number; height: number }) =>
    invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceWidgetVisibility, input),
  requestWidgetAction: (action: LiveVoiceWidgetAction) =>
    invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceWidgetAction, { action }),
  reportWidgetOwnerState: (input: { callId: string; errorCode: string | null; decisionWaiting: boolean }) =>
    invoke<{ ok: true }>(LIVE_VOICE_CHANNELS.invoke.liveVoiceWidgetOwnerState, input),
  onView: (listener: (view: LiveCallView) => void) => subscribe(LIVE_VOICE_CHANNELS.event.liveVoiceChanged, listener),
  onControl: (listener: (event: LiveControlEvent) => void) => subscribe(LIVE_VOICE_CHANNELS.event.liveVoiceControl, listener),
  onTranscript: (listener: (event: LiveTranscriptEvent) => void) => subscribe(LIVE_VOICE_CHANNELS.event.liveVoiceTranscript, listener),
  onWidgetState: (listener: (state: { call: LiveCallView | null; errorCode?: string; decisionWaiting?: boolean }) => void) =>
    subscribe(LIVE_VOICE_CHANNELS.event.liveVoiceWidgetState, listener),
  onWidgetAction: (listener: (event: { action: LiveVoiceWidgetAction }) => void) =>
    subscribe(LIVE_VOICE_CHANNELS.event.liveVoiceWidgetAction, listener),
};

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const bridge = bridgeReader();
  if (!bridge) return () => undefined;
  return bridge.on(channel, (value) => listener(value as T));
}

export function liveError(code: string, message = code, retriable = false): Error & { code: string; retriable: boolean } {
  return Object.assign(new Error(message), { code, retriable });
}
