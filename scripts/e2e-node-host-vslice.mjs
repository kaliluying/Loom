import { runHostControlBaselineScenario } from "./e2e/host-control-baseline.mts";
import { resolveNodeHostLauncher } from "./e2e/host-control-launcher.mts";
import { runNodeHostScenario } from "./e2e/node-host-scenario.mts";
import { runArtifactScenario } from "./e2e/node-artifact-scenario.mts";

const launcher = resolveNodeHostLauncher();
await runHostControlBaselineScenario(launcher);
await runNodeHostScenario(undefined, launcher);
await runArtifactScenario(launcher);
console.log(`node-host-vslice (${launcher.name}): PASS`);
