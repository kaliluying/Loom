import { runHostControlBaselineScenario } from "./e2e/host-control-baseline.mts";
import { parseLauncherArg, resolveHostLauncher } from "./e2e/host-control-launcher.mts";
import { runPythonHostScenario } from "./e2e/python-host-scenario.mts";
import { runArtifactScenario } from "./e2e/python-artifact-scenario.mts";

const launcher = resolveHostLauncher(parseLauncherArg(process.argv.slice(2)));
await runHostControlBaselineScenario(launcher);
await runPythonHostScenario(undefined, launcher);
await runArtifactScenario(launcher);
console.log(`python-host-vslice (${launcher.name}): PASS`);
