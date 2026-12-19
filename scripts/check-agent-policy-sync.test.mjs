import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const references = [
  "docs/spec/00-baseline.md",
  "docs/spec/06-delivery/03-ai-development-workflow.md",
  "docs/spec/06-delivery/04-e2e-test-plan.md",
  "docs/spec/06-delivery/05-change-checklist.md",
  "docs/agents/issue-tracker.md",
  "docs/agents/triage-labels.md",
  "docs/agents/domain.md",
  "docs/architecture/hotspots.json",
];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-policy-"));
  mkdirSync(join(root, "scripts"));
  cpSync(
    join(repoRoot, "scripts/check-agent-policy-sync.mjs"),
    join(root, "scripts/check-agent-policy-sync.mjs"),
  );
  cpSync(join(repoRoot, "AGENTS.md"), join(root, "AGENTS.md"));
  cpSync(join(repoRoot, "CLAUDE.md"), join(root, "CLAUDE.md"));
  for (const reference of references) {
    const file = join(root, reference);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "fixture\n");
  }
  return root;
}

function check(root) {
  return spawnSync(
    process.execPath,
    [join(root, "scripts/check-agent-policy-sync.mjs")],
    {
    cwd: root,
    encoding: "utf8",
    },
  );
}

test("agent policy check accepts complete files under the byte budget", () => {
  const root = fixture();
  try {
    const result = check(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /policy sync check passed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent policy check rejects an entry file over the byte budget", () => {
  const root = fixture();
  try {
    const agentsPath = join(root, "AGENTS.md");
    const agents = readFileSync(agentsPath, "utf8");
    writeFileSync(agentsPath, `${agents}${"x".repeat(16 * 1024)}`);
    const result = check(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AGENTS.md: exceeds the 16384-byte agent-context budget/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent policy check rejects a missing referenced file", () => {
  const root = fixture();
  try {
    rmSync(join(root, references[0]));
    const result = check(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /required agent reference is missing: docs\/spec\/00-baseline\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
