import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createFrameBatcher } from "../src/lib/frame-batcher.ts";

const desktopRoot = fileURLToPath(new URL("..", import.meta.url));
const assetsDir = join(desktopRoot, "out/renderer/assets");

async function loadAssistantTurnModule() {
  const { createServer } = await import("vite");
  const server = await createServer({
    root: desktopRoot,
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
    resolve: {
      alias: [
        { find: "@renderer", replacement: join(desktopRoot, "src") },
        { find: "@loom/i18n", replacement: join(desktopRoot, "../../packages/i18n/src/index.ts") },
      ],
    },
  });
  try {
    return await server.ssrLoadModule("/src/features/chat/transcript/AssistantTurn.tsx");
  } finally {
    await server.close();
  }
}

function withFakeRaf(fn) {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  let nextId = 1;
  const callbacks = new Map();
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    callbacks.delete(id);
  };
  const stepFrame = () => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const cb of pending) cb(performance.now());
  };
  try {
    return fn({ stepFrame, pendingCount: () => callbacks.size });
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
}

test("createFrameBatcher coalesces streaming token deltas per animation frame", () => {
  withFakeRaf(({ stepFrame, pendingCount }) => {
    const flushes = [];
    const batcher = createFrameBatcher((values) => {
      flushes.push(values);
    });

    const merge = (prev, next) => ({
      ...next,
      text: prev.text + next.text,
    });

    batcher.enqueue("msg:s1:a1", { id: "a1", text: "Hello" }, merge);
    batcher.enqueue("msg:s1:a1", { id: "a1", text: ", " }, merge);
    batcher.enqueue("msg:s1:a1", { id: "a1", text: "world!" }, merge);

    assert.equal(flushes.length, 0, "must not flush synchronously before frame");
    assert.equal(pendingCount(), 1, "must schedule only one animation frame");

    stepFrame();
    assert.equal(flushes.length, 1);
    assert.deepEqual(flushes[0], [{ id: "a1", text: "Hello, world!" }]);
    assert.equal(batcher.size, 0);
  });
});

test("createFrameBatcher flushNow delivers pending deltas immediately on terminal events", () => {
  withFakeRaf(({ stepFrame, pendingCount }) => {
    const flushes = [];
    const batcher = createFrameBatcher((values) => {
      flushes.push(values);
    });

    batcher.enqueue("msg:s1:a1", "tail-delta");
    assert.equal(pendingCount(), 1);

    batcher.flushNow();
    assert.equal(flushes.length, 1);
    assert.deepEqual(flushes[0], ["tail-delta"]);
    assert.equal(pendingCount(), 0, "must cancel queued animation frame");

    stepFrame();
    assert.equal(flushes.length, 1, "must not double-flush after flushNow");
  });
});

test("transcriptEntryEqual preserves memoization for settled prior entries during tail streaming", async () => {
  const { transcriptEntryEqual } = await loadAssistantTurnModule();
  const settledMsg = { id: "m1", role: "user", content: "hi", createdAt: 1 };
  const settledTurn = {
    kind: "assistant-turn",
    id: "t1",
    anchorId: "m2",
    parts: [
      {
        kind: "message",
        message: { id: "m2", role: "assistant", content: "done", status: "complete", createdAt: 2 },
      },
    ],
  };

  assert.equal(
    transcriptEntryEqual(
      { kind: "message", message: settledMsg },
      { kind: "message", message: settledMsg },
    ),
    true,
  );
  assert.equal(
    transcriptEntryEqual(settledTurn, {
      ...settledTurn,
      parts: [...settledTurn.parts],
    }),
    true,
  );

  const streamingTail = {
    kind: "assistant-turn",
    id: "t2",
    anchorId: "m3",
    parts: [
      {
        kind: "message",
        message: { id: "m3", role: "assistant", content: "He", status: "streaming", createdAt: 3 },
      },
    ],
  };
  const nextTail = {
    ...streamingTail,
    parts: [
      {
        kind: "message",
        message: { id: "m3", role: "assistant", content: "Hello", status: "streaming", createdAt: 3 },
      },
    ],
  };
  assert.equal(transcriptEntryEqual(streamingTail, nextTail), false);
});

test("renderer build excludes Mermaid, Cytoscape, and Shiki core/engine/langs from eager chunks", (t) => {
  if (!existsSync(assetsDir)) {
    t.skip("renderer build output not present");
    return;
  }
  const indexHtml = readFileSync(join(desktopRoot, "out/renderer/index.html"), "utf8");
  const entryMatch = indexHtml.match(/src="\.\/assets\/(index-[^"]+\.js)"/);
  assert.ok(entryMatch, "index.html must reference an entry script");
  const entryCode = readFileSync(join(assetsDir, entryMatch[1]), "utf8");

  assert.doesNotMatch(entryCode, /createJavaScriptRegexEngine/);
  assert.doesNotMatch(entryCode, /mermaid\.render/);
  assert.doesNotMatch(entryCode, /cytoscape\.esm/);

  const files = readdirSync(assetsDir);
  const markdownFile = files.find((f) => /^Markdown-.*\.js$/.test(f));
  assert.ok(markdownFile, "Markdown chunk must exist");
  const markdownCode = readFileSync(join(assetsDir, markdownFile), "utf8");
  const staticImports = [...markdownCode.matchAll(/from\s*"\.\/([^"]+)"/g)].map(
    (m) => m[1],
  );
  for (const imp of staticImports) {
    assert.doesNotMatch(imp, /^(mermaid\.core|cytoscape\.esm|engine-javascript|core)-/);
  }
  assert.match(markdownCode, /import\("\.\/core-[^"]+\.js"\)/);
  assert.match(markdownCode, /import\("\.\/engine-javascript-[^"]+\.js"\)/);
  assert.match(markdownCode, /import\("\.\/mermaid\.core-[^"]+\.js"\)/);
  assert.doesNotMatch(markdownCode, /cytoscape\.esm/);

  assert.ok(
    files.some((f) => /^mermaid\.core-.*\.js$/.test(f)),
    "Mermaid must emit a separate lazy chunk",
  );
  assert.ok(
    files.some((f) => /^cytoscape\.esm-.*\.js$/.test(f)),
    "Cytoscape must emit a separate lazy chunk",
  );
  assert.ok(
    files.some((f) => /^engine-javascript-.*\.js$/.test(f)),
    "Shiki JS engine must emit a separate lazy chunk",
  );
  assert.ok(
    files.some((f) => /^core-.*\.js$/.test(f)),
    "Shiki core must emit a separate lazy chunk",
  );
});
