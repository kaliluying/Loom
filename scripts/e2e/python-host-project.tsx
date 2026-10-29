import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { api } from "../../apps/desktop/src/lib/api";
import { ProjectsPage } from "../../apps/desktop/src/pages/ProjectsPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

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
  interface Window {
    __pythonProjectConfig: ProjectConfig;
  }
}

const config = window.__pythonProjectConfig;
const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: en } }, initImmediate: false });
useAppStore.setState({
  sessions: [],
  workspace: null,
  openProjectPaths: [config.primaryPath],
  projectMeta: {},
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

function inputName(value: string) {
  const input = document.querySelector<HTMLInputElement>("#project-edit-name")!;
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
  const created = await api.createProjectGroup("Created through Main", [config.createdPath]);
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
  const importedSettings = memory.memory.content === "Imported project memory" &&
    instructions.content === "Imported project instructions";
  return {
    ok: saved && promoted && preserved && Boolean(created.group.id) && importedSettings && invalidRootRejected,
    saved,
    promoted,
    preserved,
    createdGroupId: created.group.id,
    importedSettings,
    invalidRootRejected,
    groupId: savedGroup?.id,
  };
};
