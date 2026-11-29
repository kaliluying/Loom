import { LIVE_VOICE_CHANNELS } from "@pi-desktop/voice/protocol";
import { LiveCallController, liveVoiceApi } from "@pi-desktop/voice/ui";

function expect(value, expected) {
  if (value !== expected) throw new Error(`Expected ${expected}; received ${value}`);
}

if (!location.hash) window.voiceTest = async (hangup = true) => {
  expect(document.styleSheets.length, 2);
  const overlay = getComputedStyle(document.querySelector(".voice-overlay-content"));
  expect(overlay.backgroundColor, "rgb(255, 255, 255)");
  expect(overlay.borderTopWidth, "1px");
  const invalid = await window.piDesktop.invoke(LIVE_VOICE_CHANNELS.invoke.liveVoicePrepare, { invalid: true });
  expect(invalid.error?.code, "LIVE_PROTOCOL_ERROR");
  const unrelatedInvoke = await window.piDesktop.invoke("unrelated-channel").catch(() => "refused");
  expect(unrelatedInvoke, "refused");

  const source = new AudioContext();
  const { stream } = source.createMediaStreamDestination();
  navigator.mediaDevices.getUserMedia = async () => stream;
  const controller = new LiveCallController({
    getSettings: async () => ({}),
    onSettingsChanged: () => () => {},
    getActiveSessionId: () => null,
    selectSession: async () => {},
    onLiveVoicePort: window.piDesktop.onLiveVoicePort,
    pcmWorkletUrl: new URL("pcm-worklet.js", location.href).href,
  });
  let keepOpen = false;
  try {
    await controller.refreshStatus();
    expect(controller.getSnapshot().status?.bindings[0]?.selectable, true);
    await controller.start();
    expect(controller.getSnapshot().call?.phase, "connected");
    expect(controller.getSnapshot().call?.muted, true);
    await controller.toggleMute();
    expect(controller.getSnapshot().call?.muted, false);
    await controller.toggleMute();
    expect(controller.getSnapshot().call?.muted, true);
    if (!hangup) {
      window.verifyVoiceReleased = async () => {
        expect(stream.getAudioTracks()[0].readyState, "ended");
        await source.close();
        return true;
      };
      keepOpen = true;
      return "connected";
    }
    await controller.end();
    const { call } = await liveVoiceApi.status();
    expect(call?.mediaRelease, "confirmed");
    expect(stream.getAudioTracks()[0].readyState, "ended");
    return call?.phase;
  } finally {
    if (!keepOpen) await source.close();
  }
};
