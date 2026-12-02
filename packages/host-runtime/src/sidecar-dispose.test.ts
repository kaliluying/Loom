import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

it("kills a sidecar that ignores SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-dispose-"));
  const note = join(dir, "signal.txt");
  const source = `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(note)}, "started");
    process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(note)}, "term"); });
    setInterval(() => {}, 1000);
  `;
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", source] },
    onStderr: () => {},
  });
  const ready = Date.now() + 2_000;
  while (!existsSync(note) && Date.now() < ready) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await sidecar.dispose();
  const child = (sidecar as unknown as {
    child: { exitCode: number | null; signalCode: string | null; pid?: number };
  }).child;
  expect(child.signalCode, `exit=${child.exitCode} signal=${child.signalCode}`).toBe("SIGKILL");
  expect(readFileSync(note, "utf8")).toBe("term");
});
