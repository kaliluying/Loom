#!/usr/bin/env node

/**
 * Counts the two escape hatches TypeScript lets us write past a type boundary:
 * `as unknown as` and `as any`. Every occurrence lives in
 * `scripts/type-escapes-allowlist.json` as a baseline, so a new escape fails
 * this check and an escape that disappears updates the baseline.
 *
 * The scan is textual, like `scripts/check-architecture.mjs`: it does not parse
 * the file, so an escape inside a comment or a string counts too. That is the
 * conservative direction — a false positive can be fixed by rewording, a missed
 * escape cannot be seen at all.
 *
 * Usage:
 *   node scripts/check-type-escapes.mjs
 *   node scripts/check-type-escapes.mjs --root <dir> --baseline <file>
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

const sourceRoots = ["apps", "packages", "scripts"];
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".ts", ".tsx"]);
// This gate and its self-test name the patterns as data, so they are not scanned.
const selfFiles = new Set([
  "scripts/check-type-escapes.mjs",
  "scripts/check-type-escapes.test.mjs",
]);
const excludedSegments = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-bundle",
  "out",
  "release",
  "target",
  "coverage",
]);

const escapes = [
  { key: "asUnknownAs", pattern: /\bas\s+unknown\s+as\b/g },
  { key: "asAny", pattern: /\bas\s+any\b/g },
];

const defaultBaseline = "scripts/type-escapes-allowlist.json";

function parseArgs(argv) {
  const options = {
    root: process.cwd(),
    baseline: resolve(process.cwd(), defaultBaseline),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--root") {
      options.root = resolve(argv[index + 1] ?? "");
      options.baseline = resolve(options.root, defaultBaseline);
      index += 1;
    } else if (arg === "--baseline") {
      options.baseline = resolve(argv[index + 1] ?? "");
      index += 1;
    }
  }
  return options;
}

function sourceFiles(root) {
  const files = [];
  const pending = sourceRoots.map((sourceRoot) => join(root, sourceRoot));
  while (pending.length > 0) {
    const current = pending.pop();
    if (!existsSync(current)) continue;
    const stats = statSync(current);
    if (stats.isDirectory()) {
      for (const name of readdirSync(current)) {
        if (excludedSegments.has(name)) continue;
        pending.push(join(current, name));
      }
    } else if (
      sourceExtensions.has(extname(current)) &&
      !selfFiles.has(relative(root, current).split("\\").join("/"))
    ) {
      files.push(current);
    }
  }
  return files.sort();
}

function countEscapes(root, filePath) {
  const text = readFileSync(filePath, "utf8");
  const counts = { asUnknownAs: 0, asAny: 0 };
  const lines = { asUnknownAs: [], asAny: [] };
  for (const escape of escapes) {
    const lineStarts = [];
    let line = 1;
    for (const character of text) {
      lineStarts.push(line);
      if (character === "\n") line += 1;
    }
    for (const match of text.matchAll(escape.pattern)) {
      counts[escape.key] += 1;
      if (lines[escape.key].length < 20) {
        lines[escape.key].push(lineStarts[match.index] ?? 0);
      }
    }
  }
  return { path: relative(root, filePath).split("\\").join("/"), counts, lines };
}

function readBaseline(path) {
  if (!existsSync(path)) return { value: {}, files: {} };
  const value = JSON.parse(readFileSync(path, "utf8"));
  return { value, files: value.files ?? {} };
}

function formatCounts(entry) {
  const parts = [];
  if (entry.counts.asUnknownAs > 0) parts.push(entry.counts.asUnknownAs + " as unknown as");
  if (entry.counts.asAny > 0) parts.push(entry.counts.asAny + " as any");
  return parts.join(", ");
}

const options = parseArgs(process.argv.slice(2));
const baseline = readBaseline(options.baseline);
const baselineFiles = baseline.files;
const current = new Map(
  sourceFiles(options.root).map((filePath) => {
    const entry = countEscapes(options.root, filePath);
    return [entry.path, entry];
  }),
);

const failures = [];
const additions = [];
const reductions = [];
const nextFiles = {};

for (const [path, entry] of current) {
  const allowed = baselineFiles[path] ?? { asUnknownAs: 0, asAny: 0 };
  const over = {};
  for (const escape of escapes) {
    const allowedCount = Number(allowed[escape.key] ?? 0);
    if (entry.counts[escape.key] > allowedCount) {
      over[escape.key] = entry.counts[escape.key] - allowedCount;
    }
  }
  const kept = entry.counts.asUnknownAs > 0 || entry.counts.asAny > 0;
  const allowedCounts = {
    asUnknownAs: Number(allowed.asUnknownAs ?? 0),
    asAny: Number(allowed.asAny ?? 0),
  };
  if (kept) {
    nextFiles[path] = {
      asUnknownAs: entry.counts.asUnknownAs,
      asAny: entry.counts.asAny,
      reason:
        typeof allowed.reason === "string" && allowed.reason.trim()
          ? allowed.reason
          : "TODO: say why this escape is unavoidable, or remove it.",
    };
  } else if (baselineFiles[path]) {
    reductions.push(path);
  } else if (
    allowedCounts.asUnknownAs !== entry.counts.asUnknownAs ||
    allowedCounts.asAny !== entry.counts.asAny
  ) {
    reductions.push(path);
  }
  if (Object.keys(over).length > 0) {
    const detail = escapes
      .filter((escape) => over[escape.key])
      .map(
        (escape) =>
          "+" +
          over[escape.key] +
          " " +
          escape.key +
          " (lines " +
          entry.lines[escape.key].slice(-over[escape.key]).join(", ") +
          ")",
      )
      .join("; ");
    failures.push(path + ": " + detail + "; now " + formatCounts(entry));
    additions.push(path);
  }
}

for (const path of Object.keys(baselineFiles)) {
  if (!current.has(path)) reductions.push(path);
}

for (const [path, allowed] of Object.entries(baselineFiles)) {
  const entry = current.get(path);
  if (!entry) continue;
  const allowedCounts = Number(allowed.asUnknownAs ?? 0) + Number(allowed.asAny ?? 0);
  const currentCounts = entry.counts.asUnknownAs + entry.counts.asAny;
  if (currentCounts < allowedCounts && !reductions.includes(path)) reductions.push(path);
}

const total = { asUnknownAs: 0, asAny: 0 };
for (const entry of current.values()) {
  total.asUnknownAs += entry.counts.asUnknownAs;
  total.asAny += entry.counts.asAny;
}

const nextBaseline = { ...baseline.value, files: nextFiles };
const baselineText = JSON.stringify(nextBaseline, null, "\t") + "\n";
const baselineChanged = baselineText !== (existsSync(options.baseline) ? readFileSync(options.baseline, "utf8") : "");

if (failures.length === 0 && baselineChanged) {
  writeFileSync(options.baseline, baselineText);
}

console.log("Type escape metrics");
console.log("Files scanned: " + current.size);
console.log("as unknown as: " + total.asUnknownAs);
console.log("as any: " + total.asAny);
console.log("Baselined files: " + Object.keys(baselineFiles).length);

if (reductions.length > 0 && failures.length === 0) {
  console.log("");
  console.log("Baseline updated in the working tree; commit " + defaultBaseline);
  for (const path of reductions.slice(0, 20)) console.log("  " + path);
}

if (failures.length > 0) {
  console.error("");
  console.error("Type escape check failed");
  for (const failure of failures) console.error("  " + failure);
  console.error("");
  console.error("Remove the escape, or explain it in " + defaultBaseline + " first.");
  process.exitCode = 1;
} else {
  console.log("");
  console.log("Type escape check passed");
}
