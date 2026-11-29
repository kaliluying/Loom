import { createSpeechService } from "@pi-desktop/voice";
import { LiveCallController, LivePcmSession, liveVoiceApi } from "@pi-desktop/voice/ui";

export const speech = (service: ReturnType<typeof createSpeechService>) => service.status();
export const controller = LiveCallController;
export const pcm = LivePcmSession.create;
export const playback = liveVoiceApi.reportPlayback;
