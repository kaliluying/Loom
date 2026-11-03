import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { api } from "../../apps/desktop/src/lib/api";
import { ProjectsPage } from "../../apps/desktop/src/pages/ProjectsPage";
import { ProjectCreateDialog } from "../../apps/desktop/src/components/ProjectCreateDialog";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { loadSidebarPreferences } from "../../apps/desktop/src/lib/sidebar-preferences";

type ProjectConfig = {
  groupId: string;
  primaryPath: string;
  memberPath: string;
  removablePath: string;
  createdPath: string;
  missingPath: string;
};

declare global {
  var projectEditProbe: () => Promise<unknown>;
  var projectArchiveProbe: (restore: boolean) => Promise<unknown>;
  var pythonProjectReady: Promise<unknown>;
  interface Window {
    __pythonProjectConfig: ProjectConfig;
  }
}

const config = window.__pythonProjectConfig;
const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: en } }, initImmediate: false, interpolation: { escapeValue: false } });
useAppStore.setState({
  sessions: [],
  workspace: null,
  openProjectPaths: [config.primaryPath],
  projectMeta: loadSidebarPreferences().projectMeta,
  runningSessions: { background: true },
});

function completeTask() {
  useAppStore.setState({ runningSessions: { background: false } });
  document.getElementById("background-status")!.textContent = "Background task completed";
}

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <aside className="fixture-controls">
      <strong>Python project editor integration</strong>
      <span id="background-status">Background task running</span>
      <button id="complete-background" onClick={completeTask}>Complete background task</button>
      <small>Real ProjectsPage → preload → Electron Main → Python Host</small>
    </aside>
    <main className="fixture-page"><ProjectsPage /></main>
    <ProjectCreateDialog />
  </I18nextProvider>,
);

async function until<T>(read: () => T | null | false, label: string): Promise<T> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(requestAnimationFrame);
  }
  throw new Error(`Timed out: ${label}`);
}

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
  ) ?? null;
}

async function click(label: string) {
  (await until(() => button(label), label)).click();
}

globalThis.pythonProjectReady = until(
  () => document.querySelector(".projects-row"),
  "loaded project index",
);

globalThis.projectArchiveProbe = async (restore) => {
  const path = config.memberPath;
  const row = await until(() => document.getElementById(`projects-row-${encodeURIComponent(path)}`), "edited row");
  if (restore && row.closest("section")?.querySelector("h3")?.id !== "projects-group-archived") {
    throw new Error("Archive preference was not restored after reload");
  }
  if (!row.querySelector('[aria-expanded="true"]')) {
    row.querySelector<HTMLButtonElement>(".projects-row")!.click();
  }
  await click("Open actions for Python project edited");
  await click(restore ? "Restore project" : "Archive project");
  await until(() => useAppStore.getState().projectMeta[path]?.archived === !restore, "archive preference");
  await until(() => {
    const current = document.getElementById(`projects-row-${encodeURIComponent(path)}`);
    return current?.closest("section")?.querySelector("h3")?.id === `projects-group-${restore ? "projects" : "archived"}`;
  }, "archive section");
  const group = (await api.listProjectGroups()).groups.find((item) => item.id === config.groupId);
  if (!group || group.primaryPath !== path || group.roots.length !== 2) throw new Error("Archive altered durable group");
  return { archived: !restore, groupId: group.id, persisted: loadSidebarPreferences().projectMeta[path]?.archived === !restore };
};

function inputName(value: string, selector = "#project-edit-name") {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openEditor() {
  const rowButton = await until(
    () => document
      .getElementById(`projects-row-${encodeURIComponent(config.primaryPath)}`)
      ?.querySelector<HTMLButtonElement>(".projects-row") ?? null,
    "project row",
  );
  rowButton.click();
  await click("Open actions for Python project");
  (await until(() => document.querySelector<HTMLButtonElement>('[data-action="edit-project"]'), "edit action")).click();
  await until(() => {
    const input = document.querySelector<HTMLInputElement>("#project-edit-name");
    return input && !input.disabled && input.value === "Python project" ? input : null;
  }, "loaded editor");
}

globalThis.projectEditProbe = async () => {
  await click("Add project");
  await until(() => document.querySelector("#project-create-name"), "create dialog");
  await click("Add folder");
  await until(() => document.querySelector(".project-create-folder-row"), "picked folder");
  inputName("Created through Main", "#project-create-name");
  await until(() => button("Create project") && !button("Create project")!.disabled, "create enabled");
  await click("Create project");
  await until(() => !document.querySelector("#project-create-name"), "created dialog closed");
  const created = (await api.listProjectGroups()).groups.find((group) => group.primaryPath === config.createdPath);
  if (!created || useAppStore.getState().workspace?.path !== config.createdPath) {
    throw new Error("UI create did not activate the persisted project");
  }
  let invalidRootRejected = false;
  try {
    await api.createProjectGroup("Invalid through Main", [config.missingPath]);
  } catch {
    invalidRootRejected = true;
  }
  const [memory, instructions] = await Promise.all([
    api.getProjectGroupMemory(config.groupId),
    api.getProjectGroupInstructions(config.groupId),
  ]);
  await openEditor();
  inputName("Python project edited");
  await click(`Set as Primary folder: ${config.memberPath.split(/[\\/]/).at(-1)}`);
  const primaryRow = await until(() => {
    const rows = [...document.querySelectorAll<HTMLElement>(".project-create-folder-row")];
    const first = rows[0];
    return first?.classList.contains("is-primary") && first.textContent?.includes(config.memberPath.split(/[\\/]/).at(-1)!)
      ? first
      : null;
  }, "promoted primary row");
  const promoted = Boolean(primaryRow);
  await click(`Remove folder: ${config.removablePath.split(/[\\/]/).at(-1)}`);
  await until(
    () => !document.querySelector(`[aria-label="Remove folder: ${config.removablePath.split(/[\\/]/).at(-1)}"]`),
    "removed extra folder",
  );
  completeTask();
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const preserved = document.querySelector<HTMLInputElement>("#project-edit-name")!.value === "Python project edited";
  await click("Save changes");
  await until(() => !document.querySelector("#project-edit-name"), "saved editor closed");
  const { groups } = await api.listProjectGroups();
  const savedGroup = groups.find((group) =>
    group.roots.some((root) => root.path === config.primaryPath || root.path === config.memberPath),
  );
  const saved = savedGroup?.name === "Python project edited" &&
    savedGroup?.primaryPath === config.memberPath &&
    savedGroup?.roots.length === 2 &&
    savedGroup?.roots[0]?.path === config.memberPath &&
    savedGroup?.roots[1]?.path === config.primaryPath;
  const importedSettings = memory.memory.entries?.[0]?.content === "Imported project memory" &&
    instructions.content === "Imported project instructions";
  await api.saveProjectGroupInstructions(config.groupId, "Updated project instructions");
  await api.saveProjectGroupMemory(config.groupId, [
    { id: "acceptance-memory", title: "Acceptance", content: "Updated project memory" },
  ]);
  return {
    ok: saved && promoted && preserved && Boolean(created.id) && importedSettings && invalidRootRejected,
    saved,
    promoted,
    preserved,
    createdGroupId: created.id,
    importedSettings,
    invalidRootRejected,
    groupId: savedGroup?.id,
  };
};
