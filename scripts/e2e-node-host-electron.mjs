import { createRequire } from "node:module";
import { resolve } from "node:path";
import { runElectronHostE2E } from "./e2e-python-host-electron.mjs";

const require = createRequire(import.meta.url);

process.exitCode = await runElectronHostE2E(
  require("electron"),
  [resolve("apps/desktop/out/main/node-host-e2e.js")],
  30_000,
  { launcher: "node" },
);
