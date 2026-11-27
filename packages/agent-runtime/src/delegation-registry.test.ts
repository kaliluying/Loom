import { describe, expect, it, vi } from "vitest";
import { DelegationRegistry, type DelegationRecord } from "./delegation-registry.js";
import type { SubagentRunResult } from "./subagent.js";

function record(delegationId: string, extra: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    delegationId,
    agentName: "explorer",
    modelId: "model",
    thinkingLevel: "low",
    status: "running",
    startedAt: 1,
    lastActivityAt: 1,
    turns: 0,
    toolCalls: 0,
    completion: Promise.resolve(),
    resolveCompletion: vi.fn(),
    abort: vi.fn(),
    stopRequested: false,
    ...extra,
  } as unknown as DelegationRecord;
}

function result(overrides: Partial<SubagentRunResult> = {}): SubagentRunResult {
  return { agentName: "explorer", modelId: "model", status: "completed", report: "done", turns: 1, toolCalls: 2, ...overrides } as SubagentRunResult;
}

describe("DelegationRegistry", () => {
  it("settles a running record and wakes its waiters", () => {
    const registry = new DelegationRegistry();
    const running = record("d1");
    registry.add(running);

    expect(registry.settle(running, result())).toBe(true);
    expect(running.status).toBe("completed");
    expect(running.result?.report).toBe("done");
    expect(running.completedAt).toBeGreaterThan(0);
    expect(running.resolveCompletion).toHaveBeenCalledOnce();
  });

  it("keeps a stop requested during an abort distinct from a failure", () => {
    const registry = new DelegationRegistry();
    const stopped = record("d-stop", { stopRequested: true });
    registry.settle(stopped, result({ status: "aborted" }));
    expect(stopped.status).toBe("stopped");

    const interrupted = record("d-parent");
    registry.settle(interrupted, result({ status: "aborted" }));
    expect(interrupted.status).toBe("aborted");
  });

  it("ignores a result that arrives after the run settled", () => {
    const registry = new DelegationRegistry();
    const settled = record("d-once");
    registry.settle(settled, result());
    expect(registry.settle(settled, result({ status: "failed", report: "late" }))).toBe(false);
    expect(settled.status).toBe("completed");
    expect(settled.result?.report).toBe("done");
  });

  it("prunes the oldest finished records and never a running one", () => {
    const registry = new DelegationRegistry();
    const running = record("running");
    registry.add(running);
    for (let index = 0; index < 4; index += 1) {
      const finished = record(`d${index}`);
      registry.add(finished);
      registry.settle(finished, result());
      finished.completedAt = index + 1;
    }

    registry.prune(2);

    expect(registry.all().map((entry) => entry.delegationId).sort()).toEqual(["d2", "d3", "running"]);
  });
});
