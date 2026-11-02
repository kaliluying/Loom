import { EventEmitter } from "node:events";

export class StubAutoUpdater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowPrerelease = false;
  logger = null;
}

export const autoUpdater = new StubAutoUpdater();

export default { autoUpdater };
