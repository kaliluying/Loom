import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";

function load(relative, imports) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unexpected preload dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}

test("preload buffers the launcher shown event until the renderer listener exists", () => {
  let shownEvent;
  let bridge;
  load("../electron/preload/index.ts", {
    electron: {
      contextBridge: {
        exposeInMainWorld: (name, value) => {
          assert.equal(name, "piDesktop");
          bridge = value;
        },
      },
      ipcRenderer: {
        invoke: async () => ({ ok: true, data: null }),
        on: (channel, listener) => {
          assert.equal(channel, IPC.event.pluginLauncherShown);
          shownEvent = listener;
        },
      },
      webUtils: {},
    },
    "@pi-desktop/shared/protocol": { IPC, IPC_WHITELIST },
  });

  let resets = 0;
  shownEvent();
  assert.equal(resets, 0);
  const unsubscribe = bridge.on(IPC.event.pluginLauncherShown, () => {
    resets += 1;
  });
  assert.equal(resets, 1);
  shownEvent();
  assert.equal(resets, 2);
  unsubscribe();
  shownEvent();
  assert.equal(resets, 2);
  bridge.on(IPC.event.pluginLauncherShown, () => {
    resets += 1;
  });
  assert.equal(resets, 3);
});
