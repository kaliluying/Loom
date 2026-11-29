import { IPC } from "@pi-desktop/shared/protocol";

export const LIVE_VOICE_CHANNELS = {
  invoke: {
    liveVoiceStatus: IPC.invoke.liveVoiceStatus,
    liveVoicePrepare: IPC.invoke.liveVoicePrepare,
    liveVoiceConnect: IPC.invoke.liveVoiceConnect,
    liveVoiceSetMuted: IPC.invoke.liveVoiceSetMuted,
    liveVoiceReportMedia: IPC.invoke.liveVoiceReportMedia,
    liveVoiceReportPlayback: IPC.invoke.liveVoiceReportPlayback,
    liveVoiceReportDelegation: IPC.invoke.liveVoiceReportDelegation,
    liveVoiceReportControlApplied: IPC.invoke.liveVoiceReportControlApplied,
    liveVoiceEnd: IPC.invoke.liveVoiceEnd,
    liveVoiceHeartbeat: IPC.invoke.liveVoiceHeartbeat,
    liveVoiceResolveWorkSelection: IPC.invoke.liveVoiceResolveWorkSelection,
    liveVoiceStopWorkOperation: IPC.invoke.liveVoiceStopWorkOperation,
    liveVoiceCancelQueuedOperation: IPC.invoke.liveVoiceCancelQueuedOperation,
    liveVoiceWidgetAction: IPC.invoke.liveVoiceWidgetAction,
    liveVoiceWidgetOwnerState: IPC.invoke.liveVoiceWidgetOwnerState,
    liveVoiceWidgetVisibility: IPC.invoke.liveVoiceWidgetVisibility,
  },
  event: {
    liveVoiceChanged: IPC.event.liveVoiceChanged,
    liveVoicePort: IPC.event.liveVoicePort,
    liveVoiceControl: IPC.event.liveVoiceControl,
    liveVoiceTranscript: IPC.event.liveVoiceTranscript,
    liveVoiceWidgetState: IPC.event.liveVoiceWidgetState,
    liveVoiceWidgetAction: IPC.event.liveVoiceWidgetAction,
  },
} as const;
