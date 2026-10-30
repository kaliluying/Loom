import { app } from "electron";
import { runPythonHostScenario } from "../../../../scripts/e2e/python-host-scenario.mts";
import { runArtifactScenario } from "../../../../scripts/e2e/python-artifact-scenario.mts";

const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
if (!profile) throw new Error("Python Host E2E requires an isolated Electron profile");
app.setPath("userData", profile);
app.setPath("sessionData", profile);

void app.whenReady().then(async () => {
  try {
    await runPythonHostScenario(profile);
    await runArtifactScenario();
    console.log("python-host-electron-vslice: PASS");
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    app.exit(1);
  }
});
