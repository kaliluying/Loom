import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@loom/i18n";
import { createServer } from "vite";

test("completed delegate reports appear in the collaboration bar", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { CollaborationPresenceBar } = await server.ssrLoadModule(
      "/src/features/chat/collaboration/CollaborationPresenceBar.tsx",
    );
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
    const html = renderToStaticMarkup(createElement(
      I18nextProvider,
      { i18n },
      createElement(CollaborationPresenceBar, {
        sessionId: "parent",
        visible: true,
        messages: [{
          id: "task-call",
          role: "tool",
          content: "completed",
          toolName: "Task",
          toolCallId: "task-call",
          agentName: "reviewer",
          toolStatus: "success",
          toolResult: { details: { delegationId: "worker-1", status: "completed" } },
        }],
      }),
    ));
    assert.match(html, /Subagent collaboration/);
    assert.match(html, /Open report from reviewer/);
    assert.match(html, /1 unread worker reports/);
  } finally {
    await server.close();
  }
});
