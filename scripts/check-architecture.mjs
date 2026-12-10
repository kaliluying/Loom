#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";

const sourceRoots = ["apps", "packages", "scripts"];
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".py", ".ts", ".tsx"]);
const excludedSegments = new Set([
  ".git",
  ".venv",
  "__pycache__",
  "node_modules",
  "dist",
  "out",
  "release",
  "target",
  "coverage",
]);
const excludedPrefixes = ["apps/python-host/agent_host/"];

const defaultHotspotsPath = "docs/architecture/hotspots.json";

const limits = {
  mainIndex: {
    path: "apps/desktop/electron/main/index.ts",
    max: 1_500,
  },
  appStore: {
    path: "apps/desktop/src/stores/app-store.ts",
    max: 1_000,
  },
  newTypeScript: {
    extension: ".ts/.tsx",
    max: 800,
  },
  newPython: {
    extension: ".py",
    max: 1_000,
  },
};

function graduationThreshold(filePath) {
  return extname(filePath) === ".py" ? 700 : 800;
}

function parseArgs(argv) {
  let root = process.cwd();
  let base = process.env.ARCHITECTURE_BASE || "main";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--base") {
      base = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--root") {
      root = resolve(argv[index + 1] ?? "");
      index += 1;
    }
  }
  return { root, base };
}

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function isSourcePath(filePath) {
  const segments = filePath.split("/");
  if (
    segments.some((segment) => excludedSegments.has(segment)) ||
    excludedPrefixes.some((prefix) => filePath.startsWith(prefix)) ||
    !sourceRoots.some(
      (sourceRoot) => filePath === sourceRoot || filePath.startsWith(sourceRoot + "/"),
    )
  ) {
    return false;
  }
  return sourceExtensions.has(extname(filePath));
}

function trackedSourceFiles(root) {
  return git(root, ["ls-files", "-co", "--exclude-standard"])
    .split("\n")
    .filter(Boolean)
    .filter(isSourcePath)
    .filter((filePath) => existsSync(resolve(root, filePath)));
}

function locFor(root, filePath) {
  const text = readFileSync(resolve(root, filePath), "utf8");
  const newlineCount = (text.match(/\n/g) || []).length;
  return newlineCount + (text.length > 0 && !text.endsWith("\n") ? 1 : 0);
}

function collectMetrics(root, filePaths) {
  return filePaths
    .map((path) => ({ path, loc: locFor(root, path) }))
    .sort((left, right) => right.loc - left.loc || left.path.localeCompare(right.path));
}

function revisionExists(root, revision) {
  if (!revision) return false;
  try {
    git(root, ["rev-parse", "--verify", revision]);
    return true;
  } catch {
    return false;
  }
}

function fallbackBase(root) {
  try {
    return git(root, ["rev-parse", "HEAD^"]);
  } catch {
    return null;
  }
}

function addedSourceFiles(root, base) {
  if (!base) return [];
  return git(root, ["diff", "--name-only", "--diff-filter=A", base + "...HEAD"])
    .split("\n")
    .filter(Boolean)
    .filter(isSourcePath);
}

function readAllowlist(root) {
  const path = resolve(root, "docs/architecture/allowlist.json");
  if (!existsSync(path)) return { typescript: {}, python: {} };
  const value = JSON.parse(readFileSync(path, "utf8"));
  return {
    typescript: value.typescript || {},
    python: value.python || {},
  };
}

function readHotspots(root) {
  const path = resolve(root, defaultHotspotsPath);
  if (!existsSync(path)) return { path, exists: false, raw: null, value: {}, files: {} };
  const raw = readFileSync(path, "utf8");
  const value = JSON.parse(raw);
  return {
    path,
    exists: true,
    raw,
    value,
    files: value.files || {},
  };
}

function allowlistReason(entries, path) {
  const value = entries[path];
  if (typeof value === "string") return value;
  if (value && typeof value.reason === "string") return value.reason;
  return null;
}

function formatEntry(entry) {
  return entry.path + " (" + entry.loc + " LOC)";
}

const { root, base: requestedBase } = parseArgs(process.argv.slice(2));
const base = revisionExists(root, requestedBase) ? requestedBase : fallbackBase(root);
if (requestedBase && requestedBase !== base) {
  console.warn(
    "Architecture base " +
      requestedBase +
      " is unavailable; comparing added files with " +
      (base || "no base") +
      ".",
  );
}

const metrics = collectMetrics(root, trackedSourceFiles(root));
const byPath = new Map(metrics.map((entry) => [entry.path, entry]));
const allowlist = readAllowlist(root);
const hotspots = readHotspots(root);
const failures = [];

const counts = new Map([
  [">500", metrics.filter((entry) => entry.loc > 500).length],
  [">1000", metrics.filter((entry) => entry.loc > 1_000).length],
  [">2000", metrics.filter((entry) => entry.loc > 2_000).length],
]);

for (const { path, max } of [limits.mainIndex, limits.appStore]) {
  const entry = byPath.get(path);
  if (!entry) {
    failures.push(path + " is missing");
  } else if (entry.loc > max) {
    failures.push(path + " is " + entry.loc + " LOC; maximum is " + max);
  }
}

const nextHotspots = {};
const hotspotReductions = [];
for (const path of Object.keys(hotspots.files).sort()) {
  const maxLoc = Number(hotspots.files[path]);
  const entry = byPath.get(path);
  if (!entry) {
    hotspotReductions.push(path + " (removed)");
    continue;
  }
  if (entry.loc > maxLoc) {
    failures.push(
      path +
        " is " +
        entry.loc +
        " LOC; hotspot ratchet limit is " +
        maxLoc +
        " (+" +
        (entry.loc - maxLoc) +
        "). Extract logic instead of growing this hotspot.",
    );
    nextHotspots[path] = maxLoc;
    continue;
  }
  if (entry.loc <= graduationThreshold(path)) {
    hotspotReductions.push(path + " (graduated at " + entry.loc + " LOC)");
    continue;
  }
  if (entry.loc < maxLoc) {
    hotspotReductions.push(path + " (" + maxLoc + " -> " + entry.loc + " LOC)");
  }
  nextHotspots[path] = entry.loc;
}

const addedFiles = addedSourceFiles(root, base);
const largeNewTypeScript = addedFiles
  .map((path) => byPath.get(path))
  .filter(
    (entry) =>
      entry &&
      [".ts", ".tsx"].includes(extname(entry.path)) &&
      entry.loc > limits.newTypeScript.max &&
      !entry.path.endsWith(".d.ts"),
  );
for (const entry of largeNewTypeScript) {
  if (!allowlistReason(allowlist.typescript, entry.path)) {
    failures.push(
      formatEntry(entry) +
        " is a new TypeScript source file over " +
        limits.newTypeScript.max +
        " LOC; add a documented entry to docs/architecture/allowlist.json",
    );
  }
}

const largeNewPython = addedFiles
  .map((path) => byPath.get(path))
  .filter(
    (entry) =>
      entry &&
      extname(entry.path) === ".py" &&
      entry.loc > limits.newPython.max,
  );
for (const entry of largeNewPython) {
  if (!allowlistReason(allowlist.python, entry.path)) {
    failures.push(
      formatEntry(entry) +
        " is a new Python source file over " +
        limits.newPython.max +
        " LOC; add a documented entry to docs/architecture/allowlist.json",
    );
  }
}

if (failures.length === 0 && hotspots.exists) {
  const nextText = JSON.stringify({ ...hotspots.value, files: nextHotspots }, null, 2) + "\n";
  if (nextText !== hotspots.raw) {
    writeFileSync(hotspots.path, nextText);
  }
}

console.log("Architecture metrics");
console.log("Source files: " + metrics.length);
console.log("Total LOC: " + metrics.reduce((total, entry) => total + entry.loc, 0));
console.log("");
console.log("Largest 30 source files");
for (const entry of metrics.slice(0, 30)) {
  console.log("  " + formatEntry(entry));
}
console.log("");
console.log("LOC thresholds");
for (const threshold of [">500", ">1000", ">2000"]) {
  console.log("  " + threshold + ": " + counts.get(threshold));
}
console.log("");
console.log("Enforced limits");
console.log(
  "  " +
    limits.mainIndex.path +
    ": " +
    byPath.get(limits.mainIndex.path)?.loc +
    " / " +
    limits.mainIndex.max,
);
console.log(
  "  " +
    limits.appStore.path +
    ": " +
    byPath.get(limits.appStore.path)?.loc +
    " / " +
    limits.appStore.max,
);
console.log("  Hotspot ratchet files: " + Object.keys(hotspots.files).length);
console.log("  New TS/TSX limit: " + limits.newTypeScript.max + " LOC");
console.log("  New Python limit: " + limits.newPython.max + " LOC");
console.log(
  "  New source files checked: " +
    (base ? addedFiles.length : "skipped; no usable base"),
);

if (largeNewTypeScript.length > 0) {
  console.log("");
  console.log("New large TS/TSX files");
  for (const entry of largeNewTypeScript) console.log("  " + formatEntry(entry));
}

if (largeNewPython.length > 0) {
  console.log("");
  console.log("New large Python files");
  for (const entry of largeNewPython) console.log("  " + formatEntry(entry));
}

if (hotspotReductions.length > 0 && failures.length === 0) {
  console.log("");
  console.log("Hotspot baseline updated in the working tree; commit " + defaultHotspotsPath);
  for (const item of hotspotReductions) console.log("  " + item);
}

if (failures.length > 0) {
  console.error("");
  console.error("Architecture check failed");
  for (const failure of failures) console.error("  " + failure);
  process.exitCode = 1;
} else {
  console.log("");
  console.log("Architecture check passed");
}
