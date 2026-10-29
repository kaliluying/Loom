import { app } from "electron";
import { runPythonHostScenario } from "../../../../scripts/e2e/python-host-scenario.mts";

const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
if (!profile) throw new Error("Python Host E2E requires an isolated Electron profile");
app.setPath("userData", profile);
app.setPath("sessionData", profile);

void app.whenReady().then(async () => {
  try {
    await runPythonHostScenario(profile);
    console.log("python-host-electron-vslice: PASS");
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    app.exit(1);
  }
});
