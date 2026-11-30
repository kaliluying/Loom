import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

export function createVoiceTestServer(options) {
  return createServer({
    ...options,
    resolve: {
      ...options.resolve,
      alias: {
        ...options.resolve?.alias,
        "/packages/voice": path("../../../.."),
        "/voice-host": path("../.."),
        "/electron": path("../../../../../../apps/desktop/electron"),
        "/src": path("../../../../../../apps/desktop/src"),
      },
    },
  });
}
