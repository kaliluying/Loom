import { expect, it, vi } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

it("bounds shutdown of a child that stays alive after stdin EOF", async () => {
  const ready = Promise.withResolvers<void>();
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", String.raw`
      process.stdin.resume();
      process.stderr.write("ready\n");
      setInterval(() => {}, 1000);
    `] },
    onStderr: () => ready.resolve(),
  });
  await ready.promise;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const closing = sidecar.dispose();
    expect(sidecar.dispose()).toBe(closing);
    vi.advanceTimersByTime(20_000);
    await closing;
    const child = (sidecar as unknown as { child: { signalCode: string | null } }).child;
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    vi.useRealTimers();
  }
});
