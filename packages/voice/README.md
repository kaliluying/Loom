# PI-Desktop Voice

Voice is an installable library for an Electron host. It contains local
Dictation, speech HTTP adapters, Live Voice call and media handling, and React
components. The desktop skeleton builds without voice. An integrating host
provides its own settings, window and bridge wiring, provider credentials and
network guard. For Live Work, the host supplies its session and work ports to
`LiveWorkCoordinator` from `@pi-desktop/voice/live`.

## Build and install

From the repository root, run:

```sh
pnpm --filter @pi-desktop/voice... build
pnpm --filter @pi-desktop/voice pack:standalone /absolute/path/to/output
```

In the consuming project, run:

```sh
npm install /absolute/path/to/output/pi-desktop-voice-0.21.0.tgz
```

The archive includes the private workspace code it uses, JavaScript, TypeScript
declarations and renderer assets. Its package manifest is independent of the
private workspace manifest. Electron and React are supplied by the host
when using their respective features. The native recording and transcription
packages and the model downloader can be omitted for consumers using only Live
Voice or HTTP speech.

| Entry | Host use |
| --- | --- |
| `@pi-desktop/voice` | Host Speech service and HTTP adapters |
| `@pi-desktop/voice/dictation` | Electron Main local recording and transcription service |
| `@pi-desktop/voice/live` | Live call state, Main IPC registration, owner validation and Codex adapter |
| `@pi-desktop/voice/live/electron` | Electron PCM port, WebSocket adapters and widget window |
| `@pi-desktop/voice/protocol` | Channel names for sending events from Main or integrating a custom bridge |
| `@pi-desktop/voice/preload` | Sandboxed Live Voice bridge and PCM port forwarding |
| `@pi-desktop/voice/ui` | Live call controller and React controls |
| `@pi-desktop/voice/pcm-worklet.js` | Package asset to serve as the controller's `pcmWorkletUrl` |
| `@pi-desktop/voice/voice.css`, `@pi-desktop/voice/live-voice-widget.css` | Styles for the React controls and widget |

The Main process supplies the exact renderer HTML path, optional trusted HTTP
development URL, and owning window. Use the same target for `liveOwnerFrame`,
`registerLiveVoiceIpc` and `installLiveMicrophonePermissionHandlers`. Send Live
events to that frame using `LIVE_VOICE_CHANNELS.event`. Install the permission
checks before exposing call handlers. When removing Live Voice, await the
returned IPC unregister function before tearing down the renderer bridge or
revoking microphone permissions. It ends any active call and leaves the media
release handler available until cleanup completes. Call `endForWebContents`
with `ownerGone` set on destruction to release any quarantined lease for that
window. Share a `MicrophoneLeaseRegistry` between Dictation and Live Voice when
enabling both.

The microphone helper takes over permission handling for its target Electron
session. Prefer a dedicated session, or pass the host's non-media permission
handlers as `otherPermissions.request` and `otherPermissions.check` for eligible
top-level frames. Chromium omits the main-frame flag on `fileSystem` checks, so
those checks reach the host when Electron reports a non-opaque origin and no
cross-origin embedder. The host decides which origins and paths to allow. The
returned function revokes Live media authorization while retaining that
non-media policy. Unspecified permissions are denied. To use a
partition's own proxy settings, pass its Session as `proxySession` to
`createOpenAIRealtimeAdapter` or `createGeminiAdapter`.

Bundle the preload to a single CommonJS file for the Electron sandbox:

```js
import { contextBridge, ipcRenderer } from "electron";
import { createLiveVoicePreloadBridge } from "@pi-desktop/voice/preload";

contextBridge.exposeInMainWorld("piDesktop", createLiveVoicePreloadBridge(ipcRenderer));
```

If the host uses a different bridge name, supply its bridge with
`setLiveVoiceBridgeReader`. Pass the bridge's `onLiveVoicePort` function and the
served `pcm-worklet.js` URL to `LiveCallController`. Supply translations and
host controls when mounting the React components. The styles have standalone
defaults and honor host theme tokens when provided.

From the source checkout, run the external-host fixture against a built
archive with:

```sh
pnpm --filter @pi-desktop/voice test:standalone /absolute/path/to/output/pi-desktop-voice-0.21.0.tgz
```

The Desktop host examples and their integration tests live under `test/desktop`.
Run the host tests and the mounted controls fixture from the repository root:

```sh
pnpm build:js
pnpm --filter @pi-desktop/voice test:host
pnpm --filter @pi-desktop/voice test:interaction
```

To exercise settings, microphone ownership, and the call lifecycle over local
TLS in a built Desktop checkout that includes the Voice integration, run

```sh
pnpm --filter @pi-desktop/voice test:desktop /absolute/path/to/voice-enabled-desktop
```

Append `--plain-http` to use a loopback WebSocket without TLS.
