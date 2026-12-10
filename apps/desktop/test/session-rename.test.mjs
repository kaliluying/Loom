import { readStoreSource, readSidebarSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [
  sidebarSource,
  projectsPageSource,
  projectsDetailSource,
  dialogSource,
  storeSource,
  apiSource,
  styles,
] = await Promise.all([
  readSidebarSource(),
  read("../src/pages/ProjectsPage.tsx"),
  // The archive's task rows live in the detail panel the workbench renders.
  read("../src/features/projects/ProjectDetailPanel.tsx"),
  read("../src/components/SessionRenameDialog.tsx"),
  readStoreSource(),
  read("../src/lib/api.ts"),
  loadStyles(),
]);

test("session rename is available from sidebar and project archive task rows", () => {
  assert.match(sidebarSource, /id: "rename-session"/);
  assert.match(sidebarSource, /setRenameFor\(session\)/);
  assert.match(projectsDetailSource, /projects-detail-task-rename/);
  assert.match(projectsDetailSource, /onRenameSession\(session\)/);
  assert.match(projectsDetailSource, /onContextMenu=/);
  // The panel only forwards the intent, so the page side of the wiring is
  // asserted too: a no-op prop would keep the panel green and the pencil dead.
  assert.match(projectsPageSource, /onRenameSession=\{setRenameFor\}/);
  assert.match(styles, /\.projects-detail-task-row\s*\{/);
});

test("rename dialog is modal, localized, and caps input by Unicode code points", () => {
  assert.match(dialogSource, /role="dialog"/);
  assert.match(dialogSource, /aria-modal="true"/);
  assert.match(dialogSource, /event\.key === "Escape"/);
  assert.match(dialogSource, /querySelectorAll<HTMLElement>\(/);
  assert.match(dialogSource, /draft\.trim\(\)/);
  assert.match(dialogSource, /Array\.from\(event\.target\.value\)/);
  assert.match(dialogSource, /MAX_SESSION_TITLE_LENGTH/);
  assert.match(dialogSource, /t\("session\.renameSave"\)/);
  assert.match(dialogSource, /useBlockingOverlay\(\)/);
  assert.match(styles, /\.session-rename-dialog-overlay\s*\{[^}]*z-index:\s*65;/s);
});

test("rename uses the existing IPC bridge and updates only the local session title", () => {
  assert.match(apiSource, /invoke<\{ ok: boolean \}>\(IPC\.invoke\.sessionRename, id, title\)/);
  assert.match(storeSource, /renameSession: \(id: string, title: string\) => Promise<void>/);
  assert.match(storeSource, /const nextTitle = title\.trim\(\)/);
  assert.match(storeSource, /sessions: state\.sessions\.map\(/);
  assert.match(storeSource, /session\.id === id \? \{ \.\.\.session, title: nextTitle \}/);
});
