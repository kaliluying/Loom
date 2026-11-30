import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const sidebarSource = await readFile(
  new URL("../src/components/Sidebar.tsx", import.meta.url),
  "utf8",
);
const globalStyles = await loadStyles();
const zhLocale = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);
const enLocale = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);

test("the sidebar footer is an action bar, not a fabricated identity", () => {
  // The app has no accounts; an avatar with a name implied one that never existed.
  assert.doesNotMatch(sidebarSource, /footer-profile/);
  assert.doesNotMatch(sidebarSource, /profile-menu/);
  assert.doesNotMatch(sidebarSource, /sidebar-profile-menu/);
  assert.doesNotMatch(sidebarSource, /IconUser/);
  assert.doesNotMatch(globalStyles, /\.footer-profile/);
  assert.doesNotMatch(globalStyles, /\.profile-menu/);
  for (const locale of [zhLocale, enLocale]) {
    assert.doesNotMatch(locale, /localProfile:/);
    assert.doesNotMatch(locale, /openProfileMenu:/);
  }
});

test("top nav exposes new task, scheduled tasks, and plugins while footer keeps settings", () => {
  const topNav = sidebarSource.match(
    /<nav className="sidebar-top-nav"[\s\S]*?<\/nav>/,
  )?.[0] ?? "";
  assert.ok(topNav, "sidebar top nav block is missing");
  assert.match(topNav, /data-nav="new-task"/);
  assert.match(topNav, /data-nav="scheduled"/);
  assert.match(topNav, /data-nav="plugins"/);
  assert.match(topNav, /<IconNewSession size=\{15\} aria-hidden \/>/);
  assert.match(topNav, /<IconClock size=\{15\} aria-hidden \/>/);
  assert.match(topNav, /<IconPlug size=\{15\} aria-hidden \/>/);
  assert.match(topNav, /data-nav="scheduled"[\s\S]*?aria-pressed=\{page === "scheduled"\}/);
  assert.match(topNav, /data-nav="plugins"[\s\S]*?aria-pressed=\{page === "plugins"\}/);

  assert.match(sidebarSource, /className="footer-actions"/);
  assert.match(sidebarSource, /data-nav="settings"/);
  const footer = sidebarSource.match(
    /<div className="sidebar-footer no-drag">[\s\S]*?<span className="footer-build"/,
  )?.[0] ?? "";
  assert.doesNotMatch(footer, /data-nav="plugins"/);
  assert.doesNotMatch(footer, /data-nav="scheduled"/);
  assert.doesNotMatch(sidebarSource, /data-nav="theme"/);
  assert.doesNotMatch(sidebarSource, /NotificationCenter/);
  // Logs live in Settings → About; the footer keeps a labeled Settings row + version.
  assert.doesNotMatch(sidebarSource, /openLogs/);
  const settingsBtn = footer.match(
    /<button[\s\S]*?data-nav="settings"[\s\S]*?<\/button>/,
  )?.[0] ?? "";
  assert.ok(settingsBtn, "footer settings button is missing");
  assert.match(settingsBtn, /footer-action-settings/);
  assert.match(settingsBtn, /<IconSettings size=\{15\} aria-hidden \/>/);
  assert.match(settingsBtn, /t\("nav\.settings"\)/);
  assert.match(settingsBtn, /aria-pressed=\{page === "settings"\}/);
});

test("footer sits on the sidebar content grid without a hairline", () => {
  const block = globalStyles.match(/\.sidebar-footer\s*\{[^}]+\}/)?.[0] ?? "";
  // Zero side padding keeps the chip text and trailing icon aligned with the
  // nav rows that .sidebar-body already insets by 8px. D297: the footer is set
  // apart from the nav by `margin-top: auto` and its own padding, not a rule.
  assert.match(block, /padding:\s*7px 0 2px/);
  assert.doesNotMatch(block, /border-top/);
  assert.match(globalStyles, /\.footer-build\s*\{[^}]*padding:\s*5px 8px/s);
});

test("footer action buttons keep consistent hit targets and motion tokens", () => {
  const block = globalStyles.match(/\.footer-action\s*\{[^}]+\}/)?.[0] ?? "";
  assert.match(block, /min-width:\s*32px/);
  assert.match(block, /height:\s*32px/);
  assert.match(block, /transition:[^;]*var\(--motion-duration-fast\)/);
  assert.match(globalStyles, /\.footer-action-settings\s*\{[\s\S]*?background:\s*var\(--ds-tile\);/);
});

test("the footer displays the installed version as text", () => {
  assert.match(sidebarSource, /version\?\.version \? `v\$\{version\.version\}`/);
  assert.match(sidebarSource, /<span className="footer-build" data-nav="build">\{buildLabel\}<\/span>/);
});
