import { app } from "electron";
import { runHostControlBaselineScenario } from "../../../../scripts/e2e/host-control-baseline.mts";
import { resolveHostLauncher } from "../../../../scripts/e2e/host-control-launcher.mts";
import { runPythonHostScenario } from "../../../../scripts/e2e/python-host-scenario.mts";
import { runArtifactScenario } from "../../../../scripts/e2e/python-artifact-scenario.mts";

const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
if (!profile) throw new Error("Python Host E2E requires an isolated Electron profile");
app.setPath("userData", profile);
app.setPath("sessionData", profile);

void app.whenReady().then(async () => {
  try {
    const launcher = resolveHostLauncher();
    await runHostControlBaselineScenario(launcher, profile);
    await runPythonHostScenario(profile, launcher);
    await runArtifactScenario(launcher, profile);
    console.log(`python-host-electron-vslice (${launcher.name}): PASS`);
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    app.exit(1);
  }
});
