import assert from "node:assert/strict";
import test from "node:test";
import { parityContract, runHostControlParityScenario } from "./host-control-parity.mts";
import { resolveHostLauncher } from "./host-control-launcher.mts";

test("Python and Node Hosts expose the same core parity contract", async () => {
  const python = await runHostControlParityScenario(resolveHostLauncher("python"));
  const node = await runHostControlParityScenario(resolveHostLauncher("node"));
  assert.equal(python.launcher, "python");
  assert.equal(node.launcher, "node");
  assert.deepEqual(parityContract(node), parityContract(python));
});
