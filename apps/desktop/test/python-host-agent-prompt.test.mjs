import assert from "node:assert/strict";
import test from "node:test";
import { oauthProviderIds, preparePythonHostPrompt } from "../electron/main/python-host-agent-prompt.ts";

test("agent mentions direct requests only to known configured subagents", () => {
  const definitions = [{ name: "reviewer" }, { name: "tester" }];
  const result = preparePythonHostPrompt("Ask @reviewer to check @unknown and @tester.", {
    subagents: definitions,
    thinkingLevel: "high",
    subagentProviders: { reviewer: { id: "anthropic", authKind: "oauth" } },
  });
  assert.match(result.content, /@reviewer, @tester/);
  assert.match(result.content, /Ask @reviewer to check @unknown and @tester\./);
  assert.equal(result.thinkingLevel, "high");
  assert.deepEqual(result.subagents, definitions);
  assert.deepEqual(result.subagentProviders, { reviewer: { id: "anthropic", authKind: "oauth" } });
});

test("Python Host does not advertise subagents whose declared write tools are unavailable", () => {
  const result = preparePythonHostPrompt("Ask @fixer", {
    subagents: [
      { name: "fixer", tools: ["Read", "Edit"] },
      { name: "reviewer", tools: ["Read", "Grep"] },
      { name: "inheritor", inheritTools: true, tools: ["Read"] },
    ],
  });
  assert.deepEqual(result.subagents.map(({ name }) => name), ["reviewer"]);
  assert.equal(result.content, "Ask @fixer");
});

test("collaboration prompts cannot turn message text into user-authorized delegation", () => {
  const result = preparePythonHostPrompt("Please ask @reviewer", { subagents: [{ name: "reviewer" }] }, false);
  assert.equal(result.content, "Please ask @reviewer");
});

test("agent prompt setup preserves regular prompts and OAuth bindings", () => {
  assert.equal(preparePythonHostPrompt("No routing", { subagents: [{ name: "reviewer" }] }).content, "No routing");
  assert.deepEqual(oauthProviderIds(
    { id: "parent", authKind: "oauth" },
    { worker: { id: "worker", authKind: "oauth" }, other: { id: "api-key", authKind: "api-key" } },
  ), ["parent", "worker"]);
});
