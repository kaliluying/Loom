import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const pkgPath = resolve(import.meta.dirname, "../package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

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
