import { startupProfiler } from "./bootstrap/startup-profiler";
startupProfiler.mark("main.entry");
import { app, BrowserWindow } from "electron";
import { defaultDataDir, hasSingleInstanceLock, singleInstanceRequired } from "./installation";
import { prepareStorage } from "./storage/bootstrap";

// Do not top-level-await Electron readiness: module evaluation gates the ready event.
// The full composition root is imported only after offline maintenance has finished.
if (hasSingleInstanceLock) {
  let booted = false;
  app.on("second-instance", () => {
    if (booted) return;
    const window = BrowserWindow.getAllWindows()[0];
    window?.show();
    window?.focus();
  });
  void startupProfiler
    .span("main.prepareStorage", () =>
      prepareStorage(defaultDataDir, !singleInstanceRequired),
    )
    .then(() => {
      booted = true;
      return startupProfiler.span("main.importIndex", () => import("./index"));
    })
    .catch((error: unknown) => {
      console.error("Storage startup failed", error instanceof Error ? error.message : String(error));
      app.exit(1);
    });
}
