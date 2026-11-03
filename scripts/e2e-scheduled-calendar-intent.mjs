import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PythonHost, resolvePythonHostExecutable } from "./e2e/host.mjs";

const host = new PythonHost(resolvePythonHostExecutable(), await mkdtemp(join(tmpdir(), "pi-scheduled-calendar-")));

try {
  await host.start();
  for (const cadence of ["daily", "weekly"]) {
    const created = await host.call("scheduled.create", {
      title: "Review",
      prompt: "Reply OK",
      cadence,
      enabled: false,
      schedule: { hour: 0, minute: 0, weekday: 0, weekdays: [0, 2] },
    });
    const id = created.task.id;
    await host.restart();

    const before = (await host.call("scheduled.list")).tasks.find((task) => task.id === id);
    await host.call("scheduled.update", { id, cadence: "hourly" });
    await host.restart();
    const restored = (await host.call("scheduled.list")).tasks.find((task) => task.id === id);
    assert.deepEqual(restored.schedule, before.schedule);
    assert.equal(restored.enabled, false);

    await host.call("scheduled.update", { id, cadence, schedule: before.schedule });
    assert.deepEqual(
      (await host.call("scheduled.list")).tasks.find((task) => task.id === id).schedule,
      before.schedule,
    );
    console.log(`PASS ${cadence}: Python Host persists calendar data across cadence updates and restart`);
  }
} finally {
  await host.stop();
}
