import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { resolveInsidePlugin, isFileUrlInsidePluginRoot } = await import(
  "../electron/main/plugin-paths.ts"
);
const { pluginNetFetch, MAX_FETCH_BODY_BYTES } = await import(
  "../electron/main/plugin-net-fetch.ts"
);
const { Logger } = await import("../electron/main/logger.ts");

test("resolveInsidePlugin blocks symlink escapes and validates file:// URLs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-m2-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pluginDir = join(root, "plugin");
  const outsideDir = join(root, "outside");
  mkdirSync(join(pluginDir, "views"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const insideFile = join(pluginDir, "views", "panel.html");
  const outsideFile = join(outsideDir, "secret.html");
  writeFileSync(insideFile, "<h1>ok</h1>");
  writeFileSync(outsideFile, "<h1>secret</h1>");

  const resolvedInside = resolveInsidePlugin(pluginDir, "views/panel.html");
  assert.ok(resolvedInside);
  assert.equal(isFileUrlInsidePluginRoot(pathToFileURL(resolvedInside).href, pluginDir), true);
  assert.equal(isFileUrlInsidePluginRoot("devtools://devtools/bundled/inspector.html", pluginDir), false);
  assert.equal(isFileUrlInsidePluginRoot(pathToFileURL(outsideFile).href, pluginDir), false);

  if (process.platform !== "win32") {
    const fileEscape = join(pluginDir, "views", "escape.html");
    const dirEscape = join(pluginDir, "linked-dir");
    symlinkSync(outsideFile, fileEscape);
    symlinkSync(outsideDir, dirEscape);

    assert.equal(resolveInsidePlugin(pluginDir, "views/escape.html"), null);
    assert.equal(resolveInsidePlugin(pluginDir, "linked-dir/secret.html"), null);
    assert.equal(resolveInsidePlugin(pluginDir, "linked-dir/nonexistent.html"), null);
    assert.equal(isFileUrlInsidePluginRoot(pathToFileURL(fileEscape).href, pluginDir), false);
  }
});

test("pluginNetFetch strips sensitive headers on cross-origin redirect and caps body size", async () => {
  const seenHeaders = [];
  const transport = async (url, init) => {
    seenHeaders.push({ url, headers: init.headers });
    if (url === "https://a.example/start") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://b.example/final" },
      });
    }
    return new Response("ok", { status: 200 });
  };

  const { url, result } = await pluginNetFetch(
    {
      url: "https://a.example/start",
      headers: {
        Authorization: "Bearer super-secret",
        "Proxy-Authorization": "Basic abc",
        Cookie: "sid=123",
        "X-Trace": "keep-me",
      },
    },
    () => {},
    transport,
  );
  assert.equal(url, "https://b.example/final");
  assert.equal(result.bodyText, "ok");
  assert.equal(seenHeaders[0].headers.Authorization, "Bearer super-secret");
  assert.equal(seenHeaders[1].headers.Authorization, undefined);
  assert.equal(seenHeaders[1].headers["Proxy-Authorization"], undefined);
  assert.equal(seenHeaders[1].headers.Cookie, undefined);
  assert.equal(seenHeaders[1].headers["X-Trace"], "keep-me");

  await assert.rejects(
    () =>
      pluginNetFetch(
        { url: "https://a.example/start" },
        () => {},
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "file:///etc/passwd" },
          }),
      ),
    (error) => error.code === "INVALID_ARGUMENT",
  );

  const oversizedChunk = new Uint8Array(MAX_FETCH_BODY_BYTES + 1024);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(oversizedChunk);
      controller.close();
    },
  });
  await assert.rejects(
    () =>
      pluginNetFetch(
        { url: "https://a.example/huge" },
        () => {},
        async () => new Response(stream, { status: 200 }),
      ),
    (error) => error.code === "RESPONSE_TOO_LARGE",
  );
});

test("Logger redacts roots/secrets once and persists NDJSON lines cleanly", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-m2-logger-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const logger = new Logger(dataDir, "info", { mirrorConsole: false });
  logger.app("plugin", "info", "loading " + join(dataDir, "plugins/demo"), {
    data: {
      token: "sk-1234567890abcdef",
      path: join(dataDir, "plugins/demo/index.js"),
      note: "Authorization=Bearer secretvalue123",
    },
  });
  const content = readFileSync(join(dataDir, "logs/app/plugin.log"), "utf8").trim();
  const parsed = JSON.parse(content);
  assert.match(parsed.message, /^loading <data-dir>\/plugins\/demo$/);
  assert.equal(parsed.data.token, "***REDACTED***");
  assert.equal(parsed.data.path, "<data-dir>/plugins/demo/index.js");
  assert.match(parsed.data.note, /\*\*\*REDACTED\*\*\*/);
});
