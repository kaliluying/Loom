import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const pkgPath = resolve(import.meta.dirname, "../package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const nodeHostProcessSource = readFileSync(
  resolve(import.meta.dirname, "../electron/main/node-host-process.ts"),
  "utf8",
);

test("macOS packaging includes Loom Computer Use.app without affecting non-macOS builds", () => {
  const topLevel = pkg.build?.extraResources ?? [];
  const macResources = pkg.build?.mac?.extraResources ?? [];
  const linuxResources = pkg.build?.linux?.extraResources ?? [];

  assert.equal(
    topLevel.some((entry) => entry.to === "Loom Computer Use.app"),
    false,
    "Loom Computer Use.app must not be in top-level extraResources",
  );
  assert.equal(
    linuxResources.some((entry) => entry.to === "Loom Computer Use.app"),
    false,
    "Loom Computer Use.app must not be in Linux extraResources",
  );
  const macEntry = macResources.find((entry) => entry.to === "Loom Computer Use.app");
  assert.ok(macEntry, "Loom Computer Use.app must be in mac.extraResources");
  assert.equal(macEntry.from, "../../native/computer-use/Loom Computer Use.app");
});

test("NodeHostProcess forwards LOOM_COMPUTER_USE_HELPER in its minimal child env", async () => {
  assert.match(nodeHostProcessSource, /"LOOM_COMPUTER_USE_HELPER"/);
  assert.match(nodeHostProcessSource, /resolveComputerUseHelperPathForEnv/);

  const { resolveComputerUseHelperPathForEnv } = await import(
    "../electron/main/node-host-process.ts"
  );
  const repoRoot = mkdtempSync(join(tmpdir(), "loom-desktop-cu-env-"));
  const resourcesDir = mkdtempSync(join(tmpdir(), "loom-desktop-cu-res-"));
  try {
    const devHelper = join(
      repoRoot,
      "native",
      "computer-use",
      "Loom Computer Use.app",
      "Contents",
      "MacOS",
      "LoomComputerUse",
    );
    mkdirSync(join(repoRoot, "native", "computer-use", "Loom Computer Use.app", "Contents", "MacOS"), {
      recursive: true,
    });
    writeFileSync(devHelper, "#!/bin/sh\n");
    chmodSync(devHelper, 0o755);

    const bundledMainDir = join(repoRoot, "apps", "desktop", "out", "main");
    mkdirSync(bundledMainDir, { recursive: true });
    assert.equal(
      resolveComputerUseHelperPathForEnv({ env: {}, moduleDir: bundledMainDir, resourcesPath: "" }),
      devHelper,
    );

    const packagedHelper = join(
      resourcesDir,
      "Loom Computer Use.app",
      "Contents",
      "MacOS",
      "LoomComputerUse",
    );
    mkdirSync(join(resourcesDir, "Loom Computer Use.app", "Contents", "MacOS"), {
      recursive: true,
    });
    writeFileSync(packagedHelper, "#!/bin/sh\n");
    chmodSync(packagedHelper, 0o755);
    assert.equal(
      resolveComputerUseHelperPathForEnv({
        env: {},
        moduleDir: bundledMainDir,
        resourcesPath: resourcesDir,
      }),
      packagedHelper,
    );

    assert.equal(
      resolveComputerUseHelperPathForEnv({
        env: { LOOM_COMPUTER_USE_HELPER: "/custom/helper" },
        moduleDir: bundledMainDir,
        resourcesPath: resourcesDir,
      }),
      "/custom/helper",
    );
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(resourcesDir, { recursive: true, force: true });
  }
});
