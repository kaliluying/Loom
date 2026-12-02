import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

test("a failed extension answer stays queued", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { settleExtensionPrompt } = await server.ssrLoadModule(
      "/src/components/ExtensionPromptDialog.tsx",
    );
    const queue = [{ promptId: "p1" }, { promptId: "p2" }];
    const failed = await settleExtensionPrompt(queue, "p1", async () => {
      throw new Error("host down");
    });
    assert.equal(failed.error.message, "host down");
    assert.deepEqual(failed.queue, queue);
    const answered = await settleExtensionPrompt(queue, "p1", async () => undefined);
    assert.equal(answered.error, undefined);
    assert.deepEqual(answered.queue, [{ promptId: "p2" }]);
  } finally {
    await server.close();
  }
});
