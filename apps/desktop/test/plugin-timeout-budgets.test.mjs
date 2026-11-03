import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// A plugin tool call crosses four processes, and each layer has its own
// deadline. Every inner budget must stay below the one around it, or the outer
// layer times out first and the inner layer's own error never reaches the
// model. This reads the active TypeScript runtime budgets.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const source = (path) => readFileSync(join(repoRoot, path), "utf8");

function constMs(src, name) {
  const match = src.match(new RegExp(`const ${name}(?::\\s*u64)?\\s*=\\s*([\\d_]+)\\s*;`));
  assert.ok(match, `${name} not found`);
  return Number(match[1].replaceAll("_", ""));
}

const pluginRuntime = source("apps/desktop/electron/main/plugin-runtime.ts");
const pluginMcp = source("apps/desktop/electron/main/plugin-mcp.ts");
const sharedTimeouts = source("packages/shared/src/rpc-timeouts.ts");

test("plugin completion and MCP calls fit inside the plugin tool budget", () => {
  const tool = constMs(pluginRuntime, "PLUGIN_TOOL_TIMEOUT_MS");
  assert.ok(constMs(pluginRuntime, "PLUGIN_COMPLETE_TIMEOUT_MS") < tool);
  assert.ok(constMs(pluginMcp, "MCP_CALL_TIMEOUT_MS") < tool);
});

test("the manual-compaction deadline outlasts the summary request it wraps", () => {
  // The mirrored constants are the drift risk: if the sidecar raises its stream
  // watchdog or its retry count, the shared deadline has to follow, otherwise
  // Electron times out a compaction the sidecar is still working on (#795).
  const providerRetry = source("packages/agent-runtime/src/provider-retry.ts");
  const summaryInput = source("packages/agent-runtime/src/compaction-summary-input.ts");
  const watchdog = constMs(providerRetry, "STREAM_IDLE_TIMEOUT_DEFAULT_MS");
  const retries = constMs(summaryInput, "COMPACTION_SUMMARY_MAX_RETRIES");
  const baseDelay = constMs(summaryInput, "COMPACTION_SUMMARY_RETRY_BASE_MS");
  assert.equal(constMs(sharedTimeouts, "STREAM_IDLE_TIMEOUT_MS"), watchdog);
  assert.equal(constMs(sharedTimeouts, "COMPACTION_SUMMARY_MAX_RETRIES"), retries);
  // Doubling waits after the first attempt: base + 2*base + 4*base + ...
  assert.equal(
    constMs(sharedTimeouts, "COMPACTION_SUMMARY_RETRY_BUDGET_MS"),
    baseDelay * (2 ** retries - 1),
  );
  // The constants can be right while the call site ignores them.
  assert.match(
    sharedTimeouts,
    /method === "agent\.compact"[\s\S]{0,60}?AGENT_COMPACT_RPC_TIMEOUT_MS/,
    "agent.compact must not fall back to the flat default deadline",
  );
});

test("permission approval has no transport deadline", () => {
  assert.doesNotMatch(sharedTimeouts, /PERMISSION_TIMEOUT_MS/);
});
