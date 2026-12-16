import { createRequire } from "node:module";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseLauncherArg, resolveHostLauncher } from "./e2e/host-control-launcher.mts";
import { runElectronHostE2E } from "./e2e-python-host-electron.mjs";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const launcher = resolveHostLauncher(parseLauncherArg(process.argv.slice(2)));
const root = resolve(import.meta.dirname, "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const output = join(root, "apps/desktop/out/python-read-turn");
await mkdir(output, { recursive: true });
await build({
  entryPoints: [join(root, "scripts/e2e/python-read-turn-main.mts")],
  outfile: join(root, "apps/desktop/out/main/python-read-turn-e2e.mjs"),
  bundle: true, platform: "node", format: "esm", packages: "external",
  nodePaths: [join(root, "apps/desktop/node_modules")],
});
await build({
  entryPoints: [join(root, "apps/desktop/electron/preload/index.ts")],
  outfile: join(output, "preload.cjs"),
  bundle: true, platform: "node", format: "cjs", external: ["electron"],
});
await build({
  entryPoints: [join(root, "scripts/e2e/python-read-turn.tsx")],
  outfile: join(output, "renderer.js"),
  bundle: true, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    "@loom/i18n": join(root, "packages/i18n/src/index.ts"),
    react: join(root, "apps/desktop/node_modules/react"),
    "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
  },
  nodePaths: [join(root, "apps/desktop/node_modules")],
  loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
});
const styles = ["tokens", "base", "chat-shell", "messages", "prose", "ui-kit"];
const styleText = (await Promise.all(styles.map((name) =>
  readFile(join(root, `apps/desktop/src/styles/${name}.css`), "utf8")))).join("\n");
await writeFile(join(output, "fixture.css"), styleText.replace(/@theme(?: inline)?/g, ":root") +
  "\nbody{margin:0;background:#fafafa;color:#171717;font-family:system-ui}.fixture{height:100vh;display:flex;flex-direction:column;padding:20px;box-sizing:border-box}.fixture header,.fixture form{display:flex;gap:12px;align-items:center}.fixture textarea{flex:1;min-height:60px;border:1px solid #999}.fixture header button,.fixture form button{border:1px solid #aaa;padding:8px 14px;border-radius:8px}.fixture .transcript-wrap{flex:1;min-height:0}.fixture output{padding:10px;display:block}\n");
await writeFile(join(output, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'"><link rel="stylesheet" href="fixture.css"><link rel="stylesheet" href="renderer.css"><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`);
process.exitCode = await runElectronHostE2E(
  resolveElectronBinary(root).electronBinary,
  [join(root, "apps/desktop/out/main/python-read-turn-e2e.mjs")],
  process.env.PI_PYTHON_READ_TURN_MANUAL === "1" ? 300_000 : 90_000,
  { launcher: launcher.name },
);
