import { describe, expect, it, vi } from "vitest";
import type { ContextCompactionRecord } from "@loom/shared";
import { SpeculativeCompactionController } from "./speculative-compaction.js";

function fakeCheckpoint(
  id: string,
  throughMessageId: string,
): ContextCompactionRecord {
  return {
    id,
    summary: `Summary for ${throughMessageId}`,
    firstKeptMessageId: "msg_keep",
    throughMessageId,
    tokensBefore: 160_000,
    retainedTail: [],
    details: { generation: 1, strategy: "summary" },
    providerId: "test-provider",
    modelId: "test-model",
    createdAt: "2026-12-30T00:00:00.000Z",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SpeculativeCompactionController", () => {
  it("triggers background build at 70% budget and swaps atomically in O(1) (<5ms) at 90%", async () => {
    const controller = new SpeculativeCompactionController();
    const pendingBuild = deferred<ContextCompactionRecord | undefined>();
    const builder = vi.fn(() => pendingBuild.promise);

    // Below 70% threshold: does not schedule
    const below = controller.schedule({
      sessionId: "sess_1",
      revision: 1,
      activeCheckpointId: undefined,
      tokens: 100_000,
      hardLimit: 200_000,
      build: builder,
    });
    expect(below).toBe(false);
    expect(builder).not.toHaveBeenCalled();

    // At 70% threshold (140_000 / 200_000): schedules isolated background build
    const scheduled = controller.schedule({
      sessionId: "sess_1",
      revision: 1,
      activeCheckpointId: undefined,
      tokens: 140_000,
      hardLimit: 200_000,
      build: builder,
    });
    expect(scheduled).toBe(true);
    expect(builder).toHaveBeenCalledTimes(1);
    expect(controller.getState().phase).toBe("building");

    // Duplicate schedule for same session/revision is ignored
    const duplicate = controller.schedule({
      sessionId: "sess_1",
      revision: 1,
      activeCheckpointId: undefined,
      tokens: 150_000,
      hardLimit: 200_000,
      build: builder,
    });
    expect(duplicate).toBe(false);
    expect(builder).toHaveBeenCalledTimes(1);

    // Background build finishes with immutable candidate checkpoint
    const checkpoint = fakeCheckpoint("ckpt_spec_1", "msg_42");
    pendingBuild.resolve(checkpoint);
    await controller.waitForIdle();
    expect(controller.getState().phase).toBe("ready");

    // At 90%: O(1) atomic swap in <5 ms
    const swapped = controller.tryConsumeCandidate({
      sessionId: "sess_1",
      revision: 1,
      activeCheckpointId: undefined,
      entryIds: new Set(["msg_1", "msg_42", "msg_43"]),
      hardLimit: 200_000,
    });
    expect(swapped).toBeDefined();
    expect(swapped?.checkpoint.id).toBe("ckpt_spec_1");
    expect(swapped?.swapDurationMs).toBeLessThan(5);
    expect(controller.getState().phase).toBe("idle");
    expect(controller.getState().hasCandidate).toBe(false);
  });

  it("discards stale candidate on session switch, revision mismatch, missing anchor, or tighter budget", async () => {
    const controller = new SpeculativeCompactionController();
    const checkpoint = fakeCheckpoint("ckpt_stale", "msg_anchor");

    const scheduleAndFinish = async () => {
      controller.schedule({
        sessionId: "sess_a",
        revision: 3,
        activeCheckpointId: "ckpt_prev",
        tokens: 145_000,
        hardLimit: 200_000,
        build: async () => checkpoint,
      });
      await controller.waitForIdle();
    };

    // Session mismatch
    await scheduleAndFinish();
    expect(
      controller.tryConsumeCandidate({
        sessionId: "sess_b",
        revision: 3,
        activeCheckpointId: "ckpt_prev",
        entryIds: new Set(["msg_anchor"]),
        hardLimit: 200_000,
      }),
    ).toBeUndefined();
    expect(controller.getState().hasCandidate).toBe(false);

    // Revision mismatch
    await scheduleAndFinish();
    expect(
      controller.tryConsumeCandidate({
        sessionId: "sess_a",
        revision: 4,
        activeCheckpointId: "ckpt_prev",
        entryIds: new Set(["msg_anchor"]),
        hardLimit: 200_000,
      }),
    ).toBeUndefined();

    // Active checkpoint mismatch
    await scheduleAndFinish();
    expect(
      controller.tryConsumeCandidate({
        sessionId: "sess_a",
        revision: 3,
        activeCheckpointId: "ckpt_other",
        entryIds: new Set(["msg_anchor"]),
        hardLimit: 200_000,
      }),
    ).toBeUndefined();

    // Missing anchor
    await scheduleAndFinish();
    expect(
      controller.tryConsumeCandidate({
        sessionId: "sess_a",
        revision: 3,
        activeCheckpointId: "ckpt_prev",
        entryIds: new Set(["msg_different"]),
        hardLimit: 200_000,
      }),
    ).toBeUndefined();

    // Model window shrank below candidate's budget
    await scheduleAndFinish();
    expect(
      controller.tryConsumeCandidate({
        sessionId: "sess_a",
        revision: 3,
        activeCheckpointId: "ckpt_prev",
        entryIds: new Set(["msg_anchor"]),
        hardLimit: 120_000,
      }),
    ).toBeUndefined();
  });

  it("aborts in-flight speculative build on invalidate or dispose and safely returns to idle", async () => {
    const controller = new SpeculativeCompactionController();
    let capturedSignal: AbortSignal | undefined;
    const pending = deferred<ContextCompactionRecord | undefined>();

    controller.schedule({
      sessionId: "sess_1",
      revision: 1,
      activeCheckpointId: undefined,
      tokens: 150_000,
      hardLimit: 200_000,
      build: async (signal) => {
        capturedSignal = signal;
        return pending.promise;
      },
    });

    expect(capturedSignal?.aborted).toBe(false);
    controller.invalidate("session_switch");
    expect(capturedSignal?.aborted).toBe(true);

    // Late resolution after abort MUST NOT populate candidate
    pending.resolve(fakeCheckpoint("ckpt_late", "msg_late"));
    await controller.waitForIdle();
    expect(controller.getState().hasCandidate).toBe(false);
    expect(controller.getState().phase).toBe("idle");

    // Dispose prevents future scheduling
    controller.dispose();
    const afterDispose = controller.schedule({
      sessionId: "sess_1",
      revision: 2,
      activeCheckpointId: undefined,
      tokens: 150_000,
      hardLimit: 200_000,
      build: async () => fakeCheckpoint("ckpt_after_dispose", "msg_x"),
    });
    expect(afterDispose).toBe(false);
  });

  it("silently discards background build errors so caller falls back to inline compaction", async () => {
    const controller = new SpeculativeCompactionController();
    controller.schedule({
      sessionId: "sess_1",
      revision: 1,
      activeCheckpointId: undefined,
      tokens: 150_000,
      hardLimit: 200_000,
      build: async () => {
        throw new Error("provider 503 transient error");
      },
    });

    await controller.waitForIdle();
    expect(controller.getState().phase).toBe("idle");
    expect(controller.getState().hasCandidate).toBe(false);
    expect(
      controller.tryConsumeCandidate({
        sessionId: "sess_1",
        revision: 1,
        activeCheckpointId: undefined,
        entryIds: new Set(["msg_1"]),
        hardLimit: 200_000,
      }),
    ).toBeUndefined();
  });
});
