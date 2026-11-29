import { LiveCallController } from "@pi-desktop/voice/ui";
import pcmWorkletUrl from "@pi-desktop/voice/pcm-worklet.js?url";
import { api } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";

export type { LiveVoiceSnapshot } from "@pi-desktop/voice/ui";

let controller: LiveCallController | null = null;

export function getLiveCallController(): LiveCallController {
  return (controller ??= new LiveCallController({
    getSettings: api.getSettings,
    onSettingsChanged: api.onSettingsChanged,
    onLiveVoicePort: () => window.piDesktop?.onLiveVoicePort?.() ?? (() => undefined),
    getActiveSessionId: () => useAppStore.getState().activeSessionId,
    selectSession: (sessionId) => useAppStore.getState().selectSession(sessionId),
    pcmWorkletUrl,
  }));
}
