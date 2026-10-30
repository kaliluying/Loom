import { runPythonHostScenario } from "./e2e/python-host-scenario.mts";
import { runArtifactScenario } from "./e2e/python-artifact-scenario.mts";

await runPythonHostScenario();
await runArtifactScenario();
console.log("python-host-vslice: PASS");
