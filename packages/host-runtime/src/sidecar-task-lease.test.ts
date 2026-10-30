import { expect, it, vi } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

it.each([
  [false, "tasks.begin", false],
  [false, "tasks.complete", false],
  [true, "tasks.begin", true],
  [true, "tasks.complete", true],
  [true, "tasks.delete", false],
  [true, "settings.set", false],
] as const)("Task lease bridge enabled=%s gates %s", async (enabled, method, allowed) => {
  const source = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    let pending;
    rl.on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'probe') {
        pending = request.id;
        console.log(JSON.stringify({ id: 'proxy', method: 'host.proxy',
          params: { method: request.params.method, params: { taskId: 'child' } } }));
      } else if (request.id === 'proxy') {
        console.log(JSON.stringify({ id: pending,
          ...(request.error ? { error: request.error } : { result: request.result }) }));
      }
    });`;
  const host = {
    call: vi.fn(async () => ({ ok: true })),
    onNotification: () => () => {},
    onExit: () => () => {},
  };
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", source] },
    onStderr: () => {},
    hostTaskLeases: enabled,
  });
  sidecar.setHost(host);
  try {
    if (allowed) {
      await expect(sidecar.call("probe", { method })).resolves.toEqual({ ok: true });
      expect(host.call).toHaveBeenCalledWith(method, { taskId: "child" });
    } else {
      await expect(sidecar.call("probe", { method })).rejects.toThrow("host method not allowed");
      expect(host.call).not.toHaveBeenCalled();
    }
  } finally {
    await sidecar.dispose();
  }
});
