import assert from "node:assert/strict";
import test from "node:test";
import { parityContract, runHostControlParityScenario } from "./host-control-parity.mts";
import { resolveNodeHostLauncher } from "./host-control-launcher.mts";

test("Node Host exposes the core HostControl contract", async () => {
  const result = await runHostControlParityScenario(resolveNodeHostLauncher());
  assert.equal(result.launcher, "node");
  assert.ok(parityContract(result));
});
