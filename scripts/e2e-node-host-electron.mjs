import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { runElectronHostE2E } from "./e2e-python-host-electron.mjs";

const require = createRequire(import.meta.url);
const packagedResources = process.env.LOOM_NODE_HOST_PACKAGED_RESOURCES?.trim();
const packagedEnv = packagedResources
  ? {
      LOOM_NODE_HOST_ENTRY: join(packagedResources, "app.asar", "out/main/node-host-process.js"),
      LOOM_HOST_PROTO: join(packagedResources, "host-protocol/agent_host/v1/host.proto"),
      LOOM_PYTHON_HOST_ROOT: join(packagedResources, "python-host"),
    }
  : {};
if (packagedResources) {
  for (const path of [
    join(packagedResources, "app.asar"),
    packagedEnv.LOOM_HOST_PROTO,
    join(packagedEnv.LOOM_PYTHON_HOST_ROOT, ".venv/bin/python"),
    join(packagedEnv.LOOM_PYTHON_HOST_ROOT, "pi_host/server.py"),
  ]) {
    if (!existsSync(path)) throw new Error(`Packaged Node Host resource not found: ${path}`);
  }
}

process.exitCode = await runElectronHostE2E(
  require("electron"),
  [resolve("apps/desktop/out/main/node-host-e2e.js")],
  30_000,
  { launcher: "node", env: packagedEnv },
);
