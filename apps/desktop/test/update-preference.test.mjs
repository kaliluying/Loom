import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const [
  policy,
  reminders,
  settingsPreference,
  updateSettingsSource,
  updateBannerSource,
] = await Promise.all([
  import("../electron/main/update-policy.ts"),
  import("../electron/main/manual-update-reminder.ts"),
  import("../src/features/settings/update-preference.ts"),
  readFile(new URL("../src/features/settings/agent-sections.tsx", import.meta.url), "utf8"),
  readFile(new URL("../src/components/UpdateBanner.tsx", import.meta.url), "utf8"),
]);

const {
  resolveDefaultUpdatePreference,
  resolveEffectiveUpdatePreference,
  resolveStoredUpdatePreference,
  resolveUpdateMode,
} = policy;
const { ManualUpdateReminderTracker } = reminders;
const { persistUpdatePreference } = settingsPreference;

test("supported packaged targets default to automatic updates", () => {
  assert.equal(resolveDefaultUpdatePreference("darwin", true), "automatic");
  assert.equal(resolveDefaultUpdatePreference("linux", true, { APPIMAGE: "/tmp/app.AppImage" }), "automatic");
  assert.equal(resolveDefaultUpdatePreference("linux", true, {}), "manual");
  assert.equal(resolveDefaultUpdatePreference("win32", true, {}), "manual");
});

test("unset preferences use package defaults and unsupported automatic preferences fail safe", () => {
  assert.equal(resolveStoredUpdatePreference(undefined, "automatic"), "automatic");
  assert.equal(resolveStoredUpdatePreference("manual", "automatic"), "manual");
  assert.equal(resolveStoredUpdatePreference("invalid", "manual"), "manual");
  assert.equal(resolveEffectiveUpdatePreference("automatic", false), "manual");
  assert.equal(resolveEffectiveUpdatePreference("automatic", true), "automatic");
});

test("manual preference disables in-app delivery and explicit automatic restores supported delivery", () => {
  assert.equal(resolveUpdateMode("win32", true, {}, "manual"), "manual");
  assert.equal(resolveUpdateMode("win32", true, {}, "automatic"), "manual");
  assert.equal(resolveUpdateMode("darwin", true, {}, "automatic"), "in-app");
  assert.equal(resolveUpdateMode("linux", true, {}, "automatic"), "manual");
  assert.equal(resolveUpdateMode("win32", false, {}, "automatic"), "disabled");
});

test("manual update reminder is persisted once per version and stays visible only in the current run", () => {
  const firstRun = new ManualUpdateReminderTracker();
  assert.deepEqual(firstRun.observe("0.15.9"), { show: true, persist: true });
  assert.deepEqual(firstRun.observe("0.15.9"), { show: true, persist: false });

  const afterRestart = new ManualUpdateReminderTracker("0.15.9");
  assert.deepEqual(afterRestart.observe("0.15.9"), { show: false, persist: false });
  assert.deepEqual(afterRestart.observe("0.15.10"), { show: true, persist: true });
});

test("Settings → Info saves only valid automatic/manual preferences", async () => {
  const writes = [];
  const saveSettings = async (patch) => writes.push(patch);
  assert.equal(await persistUpdatePreference("manual", saveSettings), true);
  assert.equal(await persistUpdatePreference("automatic", saveSettings), true);
  assert.equal(await persistUpdatePreference("disabled", saveSettings), false);
  assert.deepEqual(writes, [
    { updatePreference: "manual" },
    { updatePreference: "automatic" },
  ]);
  assert.match(updateSettingsSource, /<SettingsMenuSelect/);
  assert.match(updateSettingsSource, /persistUpdatePreference\(value, saveSettings\)/);
  assert.match(updateBannerSource, /manualReminder === true/);
});

test("dismissed update banner hides via persisted state, not component memory", () => {
  // The banner must consult the durable `dismissed` flag from UpdateState and
  // record the dismissal through the updatesDismiss IPC channel (#1317).
  assert.match(updateBannerSource, /update\.dismissed === true/);
  assert.match(updateBannerSource, /api\.updatesDismiss\(\)/);
});
