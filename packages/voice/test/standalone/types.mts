import { createSpeechService } from "@pi-desktop/voice";
import { VoiceService } from "@pi-desktop/voice/dictation";
import { LiveCallService, LiveWorkCoordinator, registerLiveVoiceIpc, type LiveOwner } from "@pi-desktop/voice/live";
import { createLivePcmBridge } from "@pi-desktop/voice/live/electron";
import { createLiveVoicePreloadBridge } from "@pi-desktop/voice/preload";
import { LIVE_VOICE_CHANNELS } from "@pi-desktop/voice/protocol";
import { liveVoiceApi } from "@pi-desktop/voice/ui";

// Infer public result types without referring to the source workspace.
export const speech = (service: ReturnType<typeof createSpeechService>) => service.status();
export const dictation = (service: VoiceService) => service.getSettings();
export const end = (service: LiveCallService, owner: LiveOwner, callId: string) => service.end(owner, { callId, reason: "user-ended" });
export const work = LiveWorkCoordinator;
export const pcm = createLivePcmBridge;
export const subscribe = liveVoiceApi.onView;
export const register = registerLiveVoiceIpc;
export const preload = createLiveVoicePreloadBridge;
export const channels = LIVE_VOICE_CHANNELS;
