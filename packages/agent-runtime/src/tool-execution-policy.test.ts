import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  resolveBatchExecutionMode,
  resolveTaskExecutionMode,
  toolExecutionMode,
  withDynamicBatchExecutionMode,
} from "./tool-execution-policy.js";

function msg(
  calls: Array<{ name: string; arguments?: JsonObject }>,
): AssistantMessage {
  return {
    role: "assistant",
    content: calls.map((call, index) => ({
      type: "toolCall" as const,
      id: `call-${index}`,
      name: call.name,
      arguments: call.arguments ?? {},
    })),
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

describe("toolExecutionMode", () => {
  it("allows DAG-eligible core tools to participate in parallel batches", () => {
    for (const name of ["Read", "Glob", "Grep", "RepoMap", "SymbolSearch", "Task", "Edit", "Write", "Bash"]) {
      expect(toolExecutionMode(name)).toBe("parallel");
    }
  });

  it("keeps unknown and meta tools sequential", () => {
    for (const name of ["UnknownTool", "asktool", "ToolSearch", "TaskWait", "TaskStop"]) {
      expect(toolExecutionMode(name)).toBe("sequential");
    }
  });

  it("treats computer.observe tools as parallel and mutating/system Computer Use tools as sequential", () => {
    for (const name of ["ComputerPermissions", "ComputerListApps", "ComputerAppState"]) {
      expect(toolExecutionMode(name)).toBe("parallel");
    }
    for (const name of [
      "ComputerLaunchApp",
      "ComputerClick",
      "ComputerSecondaryClick",
      "ComputerTypeText",
      "ComputerPressKey",
      "ComputerSetValue",
      "ComputerScroll",
      "ComputerDrag",
      "ComputerGrant",
    ]) {
      expect(toolExecutionMode(name)).toBe("sequential");
    }
  });
});

describe("resolveBatchExecutionMode", () => {
  it("keeps Task mixed with reads sequential by default (without read-only resolver)", () => {
    expect(resolveBatchExecutionMode(msg([{ name: "Task" }, { name: "Read" }]))).toBe("sequential");
    expect(resolveBatchExecutionMode(msg([{ name: "Task" }, { name: "Glob" }]))).toBe("sequential");
    expect(resolveBatchExecutionMode(msg([{ name: "Task" }, { name: "Grep" }]))).toBe("sequential");
    expect(resolveBatchExecutionMode(msg([{ name: "Task" }, { name: "RepoMap" }]))).toBe("sequential");
    expect(resolveBatchExecutionMode(msg([{ name: "Task" }, { name: "SymbolSearch" }]))).toBe("sequential");
  });

  it("allows read-only Task delegates to run concurrently with Read/Glob/Grep/RepoMap/SymbolSearch", () => {
    const isTaskReadOnly = (agent: string) => agent === "reader";
    expect(
      resolveBatchExecutionMode(
        msg([
          { name: "Task", arguments: { agent: "reader", task: "survey" } },
          { name: "Read", arguments: { path: "a.ts" } },
          { name: "Grep", arguments: { pattern: "foo" } },
          { name: "RepoMap", arguments: { maxChars: 4000 } },
          { name: "SymbolSearch", arguments: { query: "NodeHostStore" } },
        ]),
        { isTaskReadOnly },
      ),
    ).toBeUndefined();

    // If any Task is writable, mixed batch falls back to sequential.
    expect(
      resolveBatchExecutionMode(
        msg([
          { name: "Task", arguments: { agent: "reader", task: "survey" } },
          { name: "Task", arguments: { agent: "fixer", task: "edit" } },
          { name: "Read", arguments: { path: "a.ts" } },
        ]),
        { isTaskReadOnly },
      ),
    ).toBe("sequential");
  });

  it("allows statically verified read-only Bash commands in parallel batches", () => {
    expect(
      resolveBatchExecutionMode(
        msg([
          { name: "Bash", arguments: { command: "git status" } },
          { name: "Read", arguments: { path: "src/index.ts" } },
        ]),
      ),
    ).toBeUndefined();

    expect(
      resolveBatchExecutionMode(
        msg([
          { name: "Bash", arguments: { command: "rm -rf dist" } },
          { name: "Read", arguments: { path: "src/index.ts" } },
        ]),
      ),
    ).toBe("sequential");

    // Non-string command fails closed to sequential.
    expect(
      resolveBatchExecutionMode(
        msg([{ name: "Bash", arguments: {} }]),
      ),
    ).toBe("sequential");
  });

  it("allows Edit/Write batches to run in parallel (PathMutex serializes conflicts)", () => {
    expect(
      resolveBatchExecutionMode(
        msg([
          { name: "Edit", arguments: { path: "a.ts" } },
          { name: "Write", arguments: { path: "b.ts" } },
          { name: "Read", arguments: { path: "c.ts" } },
        ]),
      ),
    ).toBeUndefined();
  });

  it("resolves dynamic executionMode getter against the latest assistant message", () => {
    let last = msg([
      { name: "Bash", arguments: { command: "ls src" } },
      { name: "Edit", arguments: { path: "a.ts" } },
    ]);
    const tool = withDynamicBatchExecutionMode(
      { name: "Bash", executionMode: "parallel" as const },
      () => last,
      { isTaskReadOnly: (agent) => agent === "reader" },
    );
    expect(tool.executionMode).toBe("parallel");

    last = msg([
      { name: "Bash", arguments: { command: "echo hi > out.txt" } },
      { name: "Edit", arguments: { path: "a.ts" } },
    ]);
    expect(tool.executionMode).toBe("sequential");

    expect(resolveTaskExecutionMode(last)).toBe("sequential");
  });
});
