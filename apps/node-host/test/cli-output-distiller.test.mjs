import assert from "node:assert/strict";
import test from "node:test";
import {
  appendDistillerArtifactFooter,
  detectCommandFamily,
  distillCliOutput,
  distillShellContent,
  isDistillerDisabledByEnv,
} from "../dist/cli-output-distiller.js";

test("detectCommandFamily identifies supported command families accurately", () => {
  assert.equal(detectCommandFamily("git status"), "git-status");
  assert.equal(detectCommandFamily("cd /repo && git -C sub status --short"), "git-status");
  assert.equal(detectCommandFamily("git diff HEAD~1"), "git-diff");
  assert.equal(detectCommandFamily("git --no-pager log -n 20"), "git-log");
  assert.equal(detectCommandFamily("pnpm vitest run"), "test-runner");
  assert.equal(detectCommandFamily("npx jest src/foo.test.ts"), "test-runner");
  assert.equal(detectCommandFamily("node --test apps/node-host/test/shell.test.mjs"), "test-runner");
  assert.equal(detectCommandFamily("pytest -v"), "test-runner");
  assert.equal(detectCommandFamily("cargo test --workspace"), "test-runner");
  assert.equal(detectCommandFamily("pnpm tsc --noEmit"), "build-lint");
  assert.equal(detectCommandFamily("biome lint ."), "build-lint");
  assert.equal(detectCommandFamily("npx eslint src/"), "build-lint");
  assert.equal(detectCommandFamily("pnpm build"), "build-lint");
  assert.equal(detectCommandFamily("ls -la src/"), "directory-listing");
  assert.equal(detectCommandFamily("find . -name '*.ts'"), "directory-listing");

  // Non-target or piped-to-unrelated commands must pass through
  assert.equal(detectCommandFamily("printf ok"), null);
  assert.equal(detectCommandFamily("echo hello"), null);
  assert.equal(detectCommandFamily("cat package.json"), null);
  assert.equal(detectCommandFamily("git diff | wc -l"), null);
});

test("distillCliOutput passes through short outputs, opt-out, and low-savings outputs", () => {
  const shortStatus = "On branch main\nnothing to commit, working tree clean\n";
  const rShort = distillCliOutput("git status", shortStatus);
  assert.equal(rShort.applied, false);
  assert.equal(rShort.text, shortStatus);

  const manyLines = Array.from({ length: 120 }, (_, i) => `drwxr-xr-x 2 user staff 64 Dec 30 10:00 dir_${i}`).join("\n");
  const rOptOut = distillCliOutput("ls -la", manyLines, { rawOutput: true });
  assert.equal(rOptOut.applied, false);
  assert.equal(rOptOut.text, manyLines);

  // Unknown command family passes through untouched even when large
  const unknown = "x".repeat(8_000);
  const rUnknown = distillCliOutput("printf x", unknown);
  assert.equal(rUnknown.applied, false);
  assert.equal(rUnknown.family, null);
  assert.equal(rUnknown.text, unknown);

  assert.equal(isDistillerDisabledByEnv({ LOOM_DISABLE_OUTPUT_DISTILLER: "1" }), true);
  assert.equal(isDistillerDisabledByEnv({ LOOM_DISABLE_OUTPUT_DISTILLER: "true" }), true);
  assert.equal(isDistillerDisabledByEnv({ LOOM_DISABLE_OUTPUT_DISTILLER: "0" }), false);
  assert.equal(isDistillerDisabledByEnv({}), false);
});

test("git status distillation collapses hints and keeps every file path and counts", () => {
  const modified = Array.from({ length: 60 }, (_, i) => `\tmodified:   packages/core/src/module_${i}.ts`);
  const untracked = Array.from({ length: 40 }, (_, i) => `\tpackages/core/src/new_file_${i}.ts`);
  const raw = [
    "On branch feat/distiller",
    "Your branch is up to date with 'origin/feat/distiller'.",
    "",
    "Changes to be committed:",
    '  (use "git restore --staged <file>..." to unstage)',
    "\tnew file:   src/staged_a.ts",
    "",
    "Changes not staged for commit:",
    '  (use "git add <file>..." to update what will be committed)',
    '  (use "git restore <file>..." to discard changes in working directory)',
    ...modified,
    "",
    "Untracked files:",
    '  (use "git add <file>..." to include in what will be committed)',
    ...untracked,
    "",
  ].join("\n");

  const res = distillCliOutput("git status", raw);
  assert.equal(res.applied, true);
  assert.equal(res.family, "git-status");
  assert.ok(res.savedPct >= 25, `expected >=25% savings, got ${res.savedPct}%`);
  assert.ok(res.text.includes("src/staged_a.ts"));
  assert.ok(res.text.includes("packages/core/src/:"));
  assert.ok(res.text.includes("module_0.ts"));
  assert.ok(res.text.includes("module_59.ts"));
  assert.ok(res.text.includes("new_file_0.ts"));
  assert.ok(res.text.includes("new_file_39.ts"));
  assert.ok(!res.text.includes('use "git add'));
  assert.ok(!res.text.includes('use "git restore'));
});

test("git diff distillation collapses long unchanged context while preserving every changed line", () => {
  const ctx = (n, prefix) => Array.from({ length: n }, (_, i) => ` const ${prefix}_${i} = ${i}; // unchanged context line`);
  const raw = [
    "diff --git a/src/engine.ts b/src/engine.ts",
    "index 1111111..2222222 100644",
    "--- a/src/engine.ts",
    "+++ b/src/engine.ts",
    "@@ -1,40 +1,42 @@",
    ...ctx(20, "before"),
    "-const oldValue = computeLegacy();",
    "+const newValue = computeFast();",
    "+const extraCheck = validate(newValue);",
    ...ctx(25, "after"),
    "-return oldValue;",
    "+return newValue;",
    ...ctx(20, "tail"),
  ].join("\n");

  const res = distillCliOutput("git diff", raw);
  assert.equal(res.applied, true);
  assert.equal(res.family, "git-diff");
  assert.ok(res.savedPct >= 25, `expected >=25% savings, got ${res.savedPct}%`);
  assert.ok(res.text.includes("diff --git a/src/engine.ts b/src/engine.ts"));
  assert.ok(res.text.includes("-const oldValue = computeLegacy();"));
  assert.ok(res.text.includes("+const newValue = computeFast();"));
  assert.ok(res.text.includes("+const extraCheck = validate(newValue);"));
  assert.ok(res.text.includes("-return oldValue;"));
  assert.ok(res.text.includes("+return newValue;"));
  assert.match(res.text, /unchanged context lines omitted/);
});

test("git log distillation compresses multi-line verbose headers", () => {
  const entries = Array.from({ length: 20 }, (_, i) => [
    `commit ${String(i).padStart(40, "a")}`,
    "Author: Dev Engineer <dev.engineer@example.com>",
    `Date:   Wed Dec 30 10:${String(i).padStart(2, "0")}:00 2026 +0800`,
    "",
    `    feat(core): implement step ${i} optimization`,
    "",
  ].join("\n"));
  const raw = entries.join("\n");

  const res = distillCliOutput("git log -n 20", raw);
  assert.equal(res.applied, true);
  assert.equal(res.family, "git-log");
  assert.ok(res.savedPct >= 25, `expected >=25% savings, got ${res.savedPct}%`);
  assert.ok(res.text.includes("feat(core): implement step 0 optimization"));
  assert.ok(res.text.includes("feat(core): implement step 19 optimization"));
  assert.ok(!res.text.includes("Author:"));
});

test("test-runner distillation collapses PASS lines and preserves 100% of failures, assertions, stacks, and summaries", () => {
  const passing = Array.from({ length: 120 }, (_, i) => ` ✓ src/suite_${i}.test.ts > handles case ${i} 12ms`);
  const raw = [
    " RUN  v2.1.0 /repo",
    ...passing,
    " ❯ src/critical.test.ts (2 tests | 1 failed) 45ms",
    "   ✓ src/critical.test.ts > passes baseline 3ms",
    "   × src/critical.test.ts > preserves token budget invariant 42ms",
    "     → expected 1500 to be less than or equal to 1000",
    " FAIL  src/critical.test.ts > preserves token budget invariant",
    "AssertionError: expected 1500 to be less than or equal to 1000",
    " ❯ src/critical.test.ts:42:18",
    "    at runBudgetCheck (src/budget.ts:19:5)",
    " Test Files  1 failed | 120 passed (121)",
    "      Tests  1 failed | 121 passed (122)",
    "   Duration  3.21s",
  ].join("\n");

  const res = distillCliOutput("pnpm vitest run", raw);
  assert.equal(res.applied, true);
  assert.equal(res.family, "test-runner");
  assert.ok(res.savedPct >= 40, `expected >=40% savings, got ${res.savedPct}%`);
  assert.match(res.text, /passed tests collapsed/);
  assert.ok(res.text.includes("FAIL  src/critical.test.ts > preserves token budget invariant"));
  assert.ok(res.text.includes("AssertionError: expected 1500 to be less than or equal to 1000"));
  assert.ok(res.text.includes("src/critical.test.ts:42:18"));
  assert.ok(res.text.includes("at runBudgetCheck (src/budget.ts:19:5)"));
  assert.ok(res.text.includes("Test Files  1 failed | 120 passed (121)"));
  assert.ok(res.text.includes("Tests  1 failed | 121 passed (122)"));
});

test("build-lint distillation strips ANSI/progress noise and preserves all errors and warnings", () => {
  const noise = Array.from({ length: 120 }, (_, i) => `\x1b[32mtransforming (${i})\x1b[0m modules/mod_${i}.ts`);
  const raw = [
    "> @loom/app@0.1.0 build",
    "vite v5.4.0 building for production...",
    ...noise,
    "src/core/parser.ts:88:14 - error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    "  88   parseValue(input);",
    "                  ~~~~~",
    "src/ui/panel.tsx:12:5 - warning: Unused import 'React'",
    "Found 1 error in src/core/parser.ts:88",
  ].join("\n");

  const res = distillCliOutput("pnpm build", raw);
  assert.equal(res.applied, true);
  assert.equal(res.family, "build-lint");
  assert.ok(res.savedPct >= 40, `expected >=40% savings, got ${res.savedPct}%`);
  assert.ok(!res.text.includes("\x1b["));
  assert.ok(res.text.includes("src/core/parser.ts:88:14 - error TS2345"));
  assert.ok(res.text.includes("src/ui/panel.tsx:12:5 - warning: Unused import 'React'"));
  assert.ok(res.text.includes("Found 1 error in src/core/parser.ts:88"));
});

test("directory-listing distillation compacts ls -la and find while preserving entry names and counts", () => {
  const lsLines = [
    "total 1024",
    ...Array.from({ length: 200 }, (_, i) => `-rw-r--r--@ 1 developer staff   4096 Dec 30 14:22 file_${String(i).padStart(3, "0")}.ts`),
    "drwxr-xr-x@ 4 developer staff    128 Dec 30 14:22 subdir",
  ].join("\n");

  const lsRes = distillCliOutput("ls -la", lsLines);
  assert.equal(lsRes.applied, true);
  assert.equal(lsRes.family, "directory-listing");
  assert.ok(lsRes.savedPct >= 50, `expected >=50% savings, got ${lsRes.savedPct}%`);
  assert.ok(lsRes.text.includes("file_000.ts"));
  assert.ok(lsRes.text.includes("file_199.ts"));
  assert.ok(lsRes.text.includes("subdir/"));
  assert.match(lsRes.text, /201 entries/);

  const findLines = Array.from({ length: 150 }, (_, i) => `./packages/core/src/module/feature_${i}.ts`).join("\n");
  const findRes = distillCliOutput("find . -name '*.ts'", findLines);
  assert.equal(findRes.applied, true);
  assert.equal(findRes.family, "directory-listing");
  assert.ok(findRes.savedPct >= 40, `expected >=40% savings, got ${findRes.savedPct}%`);
  assert.ok(findRes.text.includes("feature_0.ts"));
  assert.ok(findRes.text.includes("feature_149.ts"));
});

test("distillShellContent handles mixed stdout/stderr and appendDistillerArtifactFooter includes handle", () => {
  const passing = Array.from({ length: 100 }, (_, i) => `ok ${i + 1} - test case ${i}`).join("\n");
  const content = [
    { kind: "stdout", text: `${passing}\n# tests 100\n# pass 99\n# fail 1\n`, json: "" },
    { kind: "stderr", text: "not ok 55 - critical check\n  AssertionError: boom\n", json: "" },
  ];
  const res = distillShellContent("node --test", content);
  assert.equal(res.applied, true);
  assert.equal(res.family, "test-runner");
  const stderrChunk = res.content.find((c) => c.kind === "stderr");
  assert.ok(stderrChunk?.text.includes("not ok 55 - critical check"));
  assert.ok(stderrChunk?.text.includes("AssertionError: boom"));

  const withFooter = appendDistillerArtifactFooter(res.content, res, {
    id: "artifact_0123456789abcdef0123456789abcdef",
    size: 12345,
    sha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  });
  const combined = withFooter.map((c) => c.text).join("\n");
  assert.ok(combined.includes("artifact_0123456789abcdef0123456789abcdef"));
  assert.ok(combined.includes("ReadArtifact"));
});
