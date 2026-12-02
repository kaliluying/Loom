import { expect, it } from "vitest";
import { InflightCheckpointer } from "./inflight-checkpoint.js";

const message = {
  id: "m1",
  role: "assistant" as const,
  content: "partial reply",
  createdAt: "2026-12-02T00:00:00.000Z",
  status: "streaming" as const,
};

it("keeps a snapshot pending when the save fails", async () => {
  const checkpointer = new InflightCheckpointer(async () => {
    throw new Error("host down");
  });
  checkpointer.observe({ sessionId: "s1", message });
  await expect(checkpointer.flush("s1")).rejects.toThrow(/not saved/);
  expect(checkpointer.pendingSessions()).toEqual(["s1"]);
});

it("drops the snapshot after a successful save", async () => {
  const checkpointer = new InflightCheckpointer(async () => undefined);
  checkpointer.observe({ sessionId: "s1", message });
  await checkpointer.flush("s1");
  expect(checkpointer.pendingSessions()).toEqual([]);
});
