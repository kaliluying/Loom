import { app, screen } from "electron";
import { writeFileSync } from "node:fs";
import type { WindowLifecycleState } from "./window";
import { clampMinimumSizeToWorkArea } from "../work-panel-window";

export type DevCaptureContext = {
  windowState: Pick<WindowLifecycleState, "mainWindow" | "host">;
  windowMinWidth: number;
  windowMinHeight: number;
  codexBounds: { readonly width: number; readonly height: number };
  workPanelMinimumWindowWidth: () => number;
  setCaptureViewportOverride: (enabled: boolean) => void;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Automated visual-capture runner activated solely when `PI_DESKTOP_CAPTURE=1`.
 * Loaded lazily outside production startup paths to keep window lifecycle isolated.
 */
export async function runDevCapture({
  windowState,
  windowMinWidth,
  windowMinHeight,
  codexBounds,
  workPanelMinimumWindowWidth,
  setCaptureViewportOverride,
}: DevCaptureContext): Promise<void> {
  const win = () => windowState.mainWindow;
  if (!win()) return;

  const evalJs = <T = unknown>(script: string): Promise<T> =>
    win()!.webContents.executeJavaScript(script) as Promise<T>;

  const shot = async (name: string) => {
    const img = await win()!.webContents.capturePage();
    writeFileSync(`/tmp/codex-screens/${name}.png`, img.toPNG());
    console.log("CAPTURE", name, img.getSize());
  };

  const clickNav = (nav: string) =>
    evalJs(
      `document.querySelector('[data-nav="${nav}"]')?.dispatchEvent(new MouseEvent('click',{bubbles:true}))`,
    );
  const setPage = (page: string) =>
    evalJs(`window.__PI_DESKTOP__?.setPage?.(${JSON.stringify(page)})`);
  const setSettingsTab = (tab: string) =>
    evalJs(`window.__PI_DESKTOP__?.setSettingsTab?.(${JSON.stringify(tab)})`);
  const setTheme = (theme: "light" | "dark") =>
    evalJs(`window.__PI_DESKTOP__?.setThemeAttr?.(${JSON.stringify(theme)})`);
  const pressEscape = () =>
    evalJs(
      `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
  const expandAllToolActivity = () =>
    evalJs(`
      (() => {
        for (const header of document.querySelectorAll(".tool-activity-header")) {
          if (header.getAttribute("aria-expanded") !== "true") {
            header.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          }
        }
      })()
    `);
  const shootLightAndDark = async (
    lightName: string,
    darkName: string,
    darkDelayMs = 350,
  ) => {
    await shot(lightName);
    await setTheme("dark");
    await wait(darkDelayMs);
    await shot(darkName);
    await setTheme("light");
  };

  try {
    // Wait until React leaves the starting gate.
    for (let i = 0; i < 40; i++) {
      const state = await evalJs<{
        readyText: string;
        theme: string;
        hasShell: boolean;
        hasSidebar: boolean;
        sidebarClass: string;
        navCount: number;
      }>(`({
        readyText: document.body?.innerText?.slice(0,80) || "",
        theme: document.documentElement.dataset.theme || "",
        hasShell: !!document.querySelector(".app-shell"),
        hasSidebar: !!document.querySelector(".sidebar, .sidebar-rail"),
        sidebarClass: document.querySelector(".sidebar, .sidebar-rail")?.className || "",
        navCount: document.querySelectorAll("[data-nav]").length,
      })`);
      console.log("CAPTURE_STATE", i, state);
      if (state.hasShell && state.navCount > 0) break;
      await wait(250);
    }

    await evalJs(`
      window.__PI_DESKTOP__?.setThemeAttr?.("light");
      window.__PI_DESKTOP__?.setPage?.("chat");
      if (document.querySelector(".sidebar-rail") && !document.querySelector(".sidebar")) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", metaKey: true, bubbles: true }));
      }
    `);
    await wait(400);
    try {
      await evalJs(
        `window.__PI_CAPTURE__ = 1; void window.__PI_DESKTOP__?.ensureVisualFixtures?.()`,
      );
    } catch {
      // fixtures optional
    }

    // Focused sidebar-status capture: one row per D135 state, in both themes.
    if (process.env.PI_DESKTOP_CAPTURE_STATUS_ONLY === "1") {
      if (process.env.PI_DESKTOP_CAPTURE_REDUCED_MOTION === "1") {
        win()!.webContents.debugger.attach("1.3");
        await win()!.webContents.debugger.sendCommand(
          "Emulation.setEmulatedMedia",
          { features: [{ name: "prefers-reduced-motion", value: "reduce" }] },
        );
      }
      await evalJs(`window.__PI_DESKTOP__?.ensureVisualFixtures?.()`);
      await wait(300);
      const statusFixture = await evalJs(
        `window.__PI_DESKTOP__?.seedSidebarStatuses?.()`,
      );
      const probeStatuses = async (theme: "light" | "dark") => {
        await setTheme(theme);
        await wait(350);
        const probe = await evalJs(`(() => ({
          theme: document.documentElement.dataset.theme,
          reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
          rows: [...document.querySelectorAll('.thread-item-status')].map((status) => {
            const row = status.closest('.thread-item');
            const rect = status.getBoundingClientRect();
            const before = getComputedStyle(status, '::before');
            return {
              state: [...status.classList].find((name) => name !== 'thread-item-status'),
              label: status.getAttribute('aria-label'),
              color: getComputedStyle(status).color,
              fill: before.backgroundColor,
              animation: before.animationName,
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              rowHeight: Math.round(row?.getBoundingClientRect().height || 0),
            };
          }),
        }))()`);
        console.log("SIDEBAR_STATUS_PROBE", probe);
        await shot(`pi-sidebar-status-${theme}`);
      };
      console.log("SIDEBAR_STATUS_FIXTURE", statusFixture);
      await probeStatuses("light");
      await probeStatuses("dark");
      console.log("CAPTURE_STATUS_DONE");
      app.quit();
      return;
    }

    // Provider fixture so settings/model-picker scenes have content.
    try {
      const existing = await windowState.host?.call<{ providers?: unknown[] }>(
        "providers.list",
        { includeDisabled: true },
      );
      if (windowState.host && (existing?.providers?.length ?? 0) === 0) {
        await windowState.host.call("providers.create", {
          name: "OJ Gateway",
          vendorKey: "custom",
          type: "openai_compatible",
          protocol: "openai_compatible",
          baseUrl: "https://api.oj.ink/v1",
          authKind: "api_key_and_base_url",
          defaultModelId: "mimo-v2.5",
          secretValue: "sk-capture-fixture",
          apiStyle: "chat_completions",
        });
        await evalJs(`void window.__PI_DESKTOP__?.refreshProviders?.()`);
        await wait(300);
      }
    } catch {
      // provider fixture optional
    }
    await wait(500);

    try {
      await evalJs(`
        (() => {
          const items = [...document.querySelectorAll('.thread-item .thread-item-main, .thread-item-main, .thread-item')];
          const prefer =
            items.find((el) => /同步代码/.test(el.textContent || '')) ||
            items.find((el) => !/新\\s*建\\s*任\\s*务|New task|未命名/i.test(el.textContent || ''));
          if (prefer) prefer.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        })()
      `);
      await wait(450);
    } catch {
      await clickNav("new-task");
      await wait(500);
    }

    try {
      if (win()!.isMinimized()) win()!.restore();
      win()!.show();
      win()!.focus();
      win()!.moveTop();
    } catch {
      // ignore window focus error
    }
    await wait(350);

    const composerProbe = await evalJs(
      `(() => { const ta=document.querySelector("textarea.composer-input"); if(!ta) return null; const r=ta.getBoundingClientRect(); return {value:ta.value, ph:ta.placeholder, h:ta.offsetHeight, y:Math.round(r.y)}; })()`,
    );
    console.log("COMPOSER_PROBE", composerProbe);
    await shot("pi-final");

    await evalJs(`
      (() => {
        const scoped = document.querySelector(
          "[data-sidebar-project-group] .thread-item-main, [data-sidebar-project-group] .thread-item",
        );
        scoped?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      })()
    `);
    await wait(700);

    await evalJs(`window.__PI_DESKTOP__?.openWorkPanel()`);
    await wait(500);
    await shootLightAndDark("pi-panel-empty", "pi-panel-empty-dark", 300);
    await wait(300);

    const openPanelArtifact = (kind: string, resource?: string) =>
      evalJs(
        `window.__PI_DESKTOP__?.openWorkPanelArtifact(${JSON.stringify(kind)}, ${JSON.stringify(resource)})`,
      );

    await openPanelArtifact("review");
    await evalJs(`void window.__PI_DESKTOP__?.seedReviewChanges?.(4)`);
    await wait(500);
    await shot("pi-panel-review");

    await expandAllToolActivity();
    await wait(400);
    await evalJs(`
      (() => {
        const rows = document.querySelectorAll(".thread-content .review-change-card-header");
        const row = rows[Math.max(0, rows.length - 2)];
        row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        row?.scrollIntoView({ block: "center" });
      })()
    `);
    await wait(450);
    await shootLightAndDark("pi-review-rows", "pi-review-rows-dark");
    await wait(250);
    await evalJs(`void window.__PI_DESKTOP__?.seedReviewChanges?.(0)`);
    await wait(250);

    const shootTurnChanges = async (files: number, name: string) => {
      await evalJs(`void window.__PI_DESKTOP__?.seedTurnChanges?.(${files})`);
      await wait(450);
      await evalJs(`document.querySelector(".turn-changes-card")?.scrollIntoView({ block: "center" })`);
      await wait(250);
      await shot(name);
    };
    await shootTurnChanges(3, "pi-turn-changes");
    await shootTurnChanges(15, "pi-turn-changes-dense");
    await setTheme("dark");
    await wait(350);
    await shot("pi-turn-changes-dense-dark");
    await setTheme("light");
    await evalJs(`document.querySelectorAll(".turn-changes-row")[1]?.click()`);
    await wait(600);
    await shot("pi-turn-changes-open-review");
    await evalJs(`void window.__PI_DESKTOP__?.seedTurnChanges?.(0)`);
    await wait(250);

    await evalJs(`void window.__PI_DESKTOP__?.seedRunRows?.(3)`);
    await wait(400);
    await expandAllToolActivity();
    await wait(400);
    await evalJs(`
      (() => {
        const row = document.querySelector(".tool-row.status-success .tool-row-header");
        row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        document.querySelector(".tool-row.status-error")?.scrollIntoView({ block: "start" });
      })()
    `);
    await wait(450);
    await shootLightAndDark("pi-run-rows", "pi-run-rows-dark");
    await wait(250);
    await evalJs(`void window.__PI_DESKTOP__?.seedRunRows?.(0)`);
    await wait(250);

    await evalJs(`void window.__PI_DESKTOP__?.seedDelegationRows?.(3)`);
    await wait(400);
    await expandAllToolActivity();
    await evalJs(`document.querySelector(".tool-activity-group.has-subagents")?.scrollIntoView({ block: "start" })`);
    await wait(450);
    await shootLightAndDark("pi-delegation-cards", "pi-delegation-cards-dark");
    await wait(250);
    await evalJs(`void window.__PI_DESKTOP__?.seedDelegationRows?.(0)`);
    await wait(250);

    await openPanelArtifact("browser");
    await wait(400);
    await shot("pi-panel-browser");

    const probeWorkPanelNewPage = async (scene: string) => {
      const probe = await evalJs<{
        blankPage: boolean;
        launcherRows: number;
        popupCount: number;
        addHasPopup: boolean;
      }>(`(() => {
        const blank = document.querySelector('[data-testid="work-panel-empty"]');
        const add = document.querySelector('.work-panel-new-tab');
        return {
          scene: ${JSON.stringify(scene)},
          viewport: { width: innerWidth, height: innerHeight },
          blankPage: Boolean(blank),
          launcherRows: blank?.querySelectorAll('.work-panel-launcher-row').length ?? 0,
          popupCount: blank?.querySelectorAll('[role="menu"]').length ?? 0,
          addHasPopup: add?.hasAttribute('aria-haspopup') ?? false,
        };
      })()`);
      console.log("WORK_PANEL_NEW_PAGE_PROBE", probe);
      if (!probe?.blankPage || probe.launcherRows < 1 || probe.popupCount || probe.addHasPopup) {
        throw new Error(`work-panel blank page contract failed in ${scene}`);
      }
    };

    await evalJs(`window.__PI_DESKTOP__?.openNewWorkPanelTab?.()`);
    await wait(350);
    await shot("pi-panel-new");
    await probeWorkPanelNewPage("new-page");
    await setTheme("dark");
    await wait(300);
    await shot("pi-panel-new-dark");
    await probeWorkPanelNewPage("new-page-dark");
    await setTheme("light");
    await wait(250);

    await evalJs(
      `document.querySelector('[data-work-panel-launcher-item="pi.browser/browser"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
    );
    await wait(500);
    await shot("pi-panel-browser-from-new");

    await openPanelArtifact("file", "apps/desktop/src/App.tsx");
    await wait(500);
    await shootLightAndDark("pi-panel-files", "pi-panel-files-dark", 300);
    await wait(250);

    const probeWorkPanelHeader = async (scene: string) => {
      const probe = await evalJs<{ overlaps: boolean | null; gap: number | null }>(`(() => {
        const rectFor = (selector) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          return {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            right: Math.round(rect.right),
            bottom: Math.round(rect.bottom),
          };
        };
        const add = rectFor('.work-panel-new-tab');
        const toggle = rectFor('.app-work-panel-toggle');
        const header = rectFor('.work-panel-header');
        return {
          scene: ${JSON.stringify(scene)},
          viewport: { width: innerWidth, height: innerHeight },
          header,
          add,
          toggle,
          gap: add && toggle ? toggle.left - add.right : null,
          overlaps: add && toggle
            ? add.left < toggle.right && add.right > toggle.left &&
              add.top < toggle.bottom && add.bottom > toggle.top
            : null,
        };
      })()`);
      console.log("WORK_PANEL_HEADER_PROBE", probe);
      if (probe?.overlaps) {
        throw new Error(`work-panel header controls overlap in ${scene}`);
      }
      if (probe?.gap != null && probe.gap < 24) {
        throw new Error(`work-panel header controls are too close in ${scene}`);
      }
    };

    await probeWorkPanelHeader("browser-from-new");
    await evalJs(`window.__PI_DESKTOP__?.setWorkPanelWidth?.(244)`);
    await wait(250);
    setCaptureViewportOverride(true);
    try {
      win()!.setMinimumSize(windowMinWidth, windowMinHeight);
      win()!.setSize(windowMinWidth, windowMinHeight, false);
      await wait(350);
      await probeWorkPanelHeader("minimum-supported");
      await shot("pi-panel-minimum-supported");
    } finally {
      win()!.setSize(codexBounds.width, codexBounds.height, false);
      const restoredMinimum = clampMinimumSizeToWorkArea(
        { width: workPanelMinimumWindowWidth(), height: windowMinHeight },
        screen.getDisplayMatching(win()!.getBounds()).workArea,
      );
      win()!.setMinimumSize(restoredMinimum.width, restoredMinimum.height);
      setCaptureViewportOverride(false);
    }

    await wait(250);
    await evalJs(`window.__PI_DESKTOP__?.collapseWorkPanel()`);
    await wait(300);
    await evalJs(`document.querySelector('.composer-model-thinking button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(250);
    await shot("pi-model-menu");
    await pressEscape();

    const setComposerDraft = (draft: string) =>
      evalJs(`
        (() => {
          const ta = document.querySelector("textarea.composer-input");
          if (!ta) return false;
          ta.focus();
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          set.call(ta, ${JSON.stringify(draft)});
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        })()
      `);
    await setComposerDraft("/");
    await wait(450);
    console.log(
      "COMPOSER_AC_SLASH",
      await evalJs(
        `(() => { const m = document.querySelector(".composer-autocomplete"); return m ? { rows: m.querySelectorAll(".composer-ac-item").length, groups: [...m.querySelectorAll(".composer-model-group-label")].map((g) => g.textContent) } : null; })()`,
      ),
    );
    await shot("pi-composer-slash");
    await setComposerDraft("@");
    await wait(450);
    console.log(
      "COMPOSER_AC_AT",
      await evalJs(
        `(() => { const m = document.querySelector(".composer-autocomplete"); return m ? { rows: m.querySelectorAll(".composer-ac-item").length, empty: m.querySelector(".composer-model-empty")?.textContent || "" } : null; })()`,
      ),
    );
    await shot("pi-composer-at");
    await setComposerDraft("");
    await wait(200);

    await evalJs(`void window.__PI_DESKTOP__?.seedTranscript?.()`);
    await wait(600);
    await shot("pi-minimap");
    console.log(
      "MINIMAP_PROBE",
      await evalJs(`
        (() => {
          const rail = document.querySelector(".minimap-rail");
          if (!rail) return null;
          const r = rail.getBoundingClientRect();
          rail.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: r.left + 10, clientY: r.top + r.height / 2 }));
          return { markers: rail.querySelectorAll(".minimap-marker").length };
        })()
      `),
    );
    await wait(350);
    await shot("pi-minimap-hover");
    await evalJs(`void window.__PI_DESKTOP__?.seedTranscript?.(0)`);
    await wait(250);

    await evalJs(`
      void window.__PI_DESKTOP__?.seedTranscript?.(6);
      window.__PI_DESKTOP__?.seedRadialMenu?.(true);
    `);
    await wait(500);
    await setTheme("light");
    const opened = await evalJs<boolean>(`(() => {
      const scroller = document.querySelector(".thread-scroll");
      if (!scroller) return false;
      const rect = scroller.getBoundingClientRect();
      scroller.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height - 150,
      }));
      return true;
    })()`);
    if (!opened) throw new Error("radial scene: transcript not found");
    await wait(450);
    const hoverRadialWedge = async (degrees: number) => {
      await evalJs(`(() => {
        const menu = document.querySelector(".radial-menu");
        if (!menu) return false;
        const rect = menu.getBoundingClientRect();
        const radius = rect.width * 0.34;
        const angle = ${(Math.PI / 180) * degrees};
        menu.dispatchEvent(new PointerEvent("pointermove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2 + Math.cos(angle) * radius,
          clientY: rect.top + rect.height / 2 + Math.sin(angle) * radius,
        }));
        return true;
      })()`);
      await wait(250);
    };
    await hoverRadialWedge(90);
    await shot("pi-radial");
    await setTheme("dark");
    await wait(250);
    await hoverRadialWedge(0);
    await shot("pi-radial-dark");
    await evalJs(`
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      window.__PI_DESKTOP__?.seedRadialMenu?.(false);
      void window.__PI_DESKTOP__?.seedTranscript?.(0);
    `);
    await wait(300);

    await setTheme("dark");
    await setPage("chat");
    await wait(250);
    await shot("pi-dark-home");
    await setPage("settings");
    await setSettingsTab("projects");
    await wait(800);
    await shot("pi-dark-project-archive");
    await setSettingsTab("general");
    await wait(800);
    await shot("pi-dark-settings");
    await setTheme("light");
    await setSettingsTab("projects");
    await wait(500);
    await shot("pi-project-archive-live");
    await setPage("scheduled");
    await wait(700);
    await shot("pi-scheduled-live");

    await evalJs(
      `window.__PI_DESKTOP__?.seedPlugins?.(4);
       window.__PI_DESKTOP__?.seedExtensions?.(3)`,
    );
    await setPage("plugins");
    await wait(350);
    await evalJs(`window.__PI_DESKTOP__?.seedPlugins?.(4)`);
    await wait(250);
    await shot("pi-plugins-live");
    await evalJs(`(() => { const d = document.querySelector('.plugins-row-details'); if (d) d.open = true; })()`);
    await wait(250);
    await shot("pi-plugins-row-details");
    await evalJs(`(() => { const d = document.querySelector('.plugins-row-details'); if (d) d.open = false; })()`);
    await evalJs(`
      (() => {
        const rows = [...document.querySelectorAll('.plugins-row')];
        const last = rows[rows.length - 1];
        last?.scrollIntoView({ block: 'center' });
        const btns = [...(last?.querySelectorAll('.plugins-row-actions .plugins-icon-btn') ?? [])];
        btns[btns.length - 1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()
    `);
    await wait(250);
    await shot("pi-plugins-row-menu");
    await pressEscape();
    await wait(150);

    const extTab = async (index: number, settle = 350) => {
      await evalJs(
        `(() => { [...document.querySelectorAll('.plugins-segment-btn')][${index}]?.dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`,
      );
      await wait(settle);
    };
    await extTab(1);
    await shot("pi-extensions-mcp");
    await evalJs(`
      (() => {
        const rows = [...document.querySelectorAll('.ext-row')];
        const last = rows[rows.length - 1];
        last?.scrollIntoView({ block: 'center' });
        last?.querySelector('.scope-chip')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          ?? last?.querySelector('.scope-seg:nth-child(2)')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()
    `);
    await wait(300);
    await shot("pi-extensions-scope");
    await pressEscape();
    await wait(150);
    await evalJs(`document.querySelector('.ext-section-actions button:last-of-type')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(300);
    await shot("pi-extensions-mcp-editor");
    await pressEscape();
    await wait(200);
    await extTab(2);
    await shot("pi-extensions-skills");
    await extTab(3);
    await shot("pi-extensions-subagents");
    await evalJs(`(() => { const r = [...document.querySelectorAll('.ext-row')]; r[r.length - 1]?.scrollIntoView({ block: 'end' }); })()`);
    await wait(300);
    await shot("pi-extensions-subagents-provided");
    await evalJs(`document.querySelector('.plugins-page')?.scrollTo(0, 0)`);
    await wait(200);
    await evalJs(`document.querySelector('.ext-section-actions button:last-of-type')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(350);
    await shot("pi-extensions-subagent-editor");
    await pressEscape();
    await wait(200);
    await setTheme("dark");
    await wait(300);
    await shot("pi-extensions-subagents-dark");
    await setTheme("light");
    await wait(250);
    await extTab(1, 250);
    await setTheme("dark");
    await wait(300);
    await shot("pi-extensions-mcp-dark");
    await setTheme("light");
    await wait(250);

    await extTab(1, 900);
    await shot("pi-plugins-market");
    await evalJs(`document.querySelector('.plugins-card-hit')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(500);
    await shot("pi-plugins-sheet");
    await pressEscape();
    await wait(250);
    await extTab(0, 250);
    await evalJs(`document.querySelector('.plugins-menu-wrap .plugins-icon-btn')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(250);
    await shot("pi-plugins-menu");
    await evalJs(`(() => { const items = [...document.querySelectorAll('.plugins-menu [role="menuitem"]')]; items[items.length - 1]?.dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`);
    await wait(300);
    await shot("pi-plugins-template");
    await evalJs(`document.querySelector('.plugins-modal-actions button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(200);

    await evalJs(`
      window.__PI_DESKTOP__?.seedPlugins?.(0);
      window.__PI_DESKTOP__?.seedExtensions?.(0);
      window.__PI_DESKTOP__?.seedPluginThemes?.(2);
    `);
    await setPage("settings");
    await setSettingsTab("general");
    await setTheme("light");
    await wait(350);
    await shot("pi-settings-live");
    await evalJs(`window.__PI_DESKTOP__?.seedPluginThemes?.(0)`);
    await setTheme("light");
    await setSettingsTab("agent");
    await wait(350);
    await shot("pi-settings-models");
    await evalJs(`
      (() => {
        const edit = document.querySelector('.model-provider-row.is-openable');
        const add = document.querySelector('.model-provider-add');
        (edit ?? add)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()
    `);
    await wait(350);
    await shot("pi-settings-provider-dialog");
    await pressEscape();
    await wait(200);

    await setPage("plugins");
    await evalJs(`document.querySelector('#plugins-tab-market')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await wait(350);
    await shot("pi-settings-extensions");
    await setPage("chat");
    await setTheme("light");
    await wait(250);

    await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }))`);
    const typeSearch = (value: string) =>
      evalJs(`
        (() => {
          const input = document.querySelector(".search-input");
          if (!input) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(value)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()
      `);
    const searchKey = (key: string) =>
      evalJs(`document.querySelector(".search-input")?.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }))`);
    await wait(450);
    await shot("pi-search");
    await typeSearch("设计");
    await wait(350);
    await shot("pi-search-query");
    await typeSearch("主题");
    await wait(350);
    await shot("pi-search-settings");
    await setTheme("dark");
    await wait(250);
    await shot("pi-search-dark");
    await setTheme("light");
    await wait(250);
    await typeSearch("插件");
    await wait(350);
    await shot("pi-search-pages");
    await typeSearch("主题");
    await wait(350);
    await searchKey("ArrowDown");
    await searchKey("Enter");
    await wait(400);
    await shot("pi-search-anchor");
    await searchKey("Escape");
    await evalJs(`document.querySelector(".search-overlay")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
    await wait(300);

    await setPage("chat");
    await wait(250);
    await clickNav("new-task");
    await wait(600);
    await evalJs(`document.querySelectorAll(".toast-dismiss").forEach((b) => b.dispatchEvent(new MouseEvent("click", { bubbles: true })))`);
    await wait(400);
    await shootLightAndDark("pi-home-light", "pi-home-dark");
    await wait(250);

    const raiseToasts = () =>
      evalJs(`
        window.__PI_DESKTOP__?.showToast?.("Provider saved", { variant: "success" });
        window.__PI_DESKTOP__?.showToast?.("Reconnecting to local backend…", { variant: "warning" });
        window.__PI_DESKTOP__?.showToast?.("Model request failed: 401 Unauthorized", { variant: "error" });
      `);
    await raiseToasts();
    await wait(400);
    await shot("pi-toasts-light");
    await setTheme("dark");
    await raiseToasts();
    await wait(400);
    await shot("pi-toasts-dark");
    await setTheme("light");
    console.log("CAPTURE_DONE");
    await pressEscape();
  } catch (error) {
    console.error(error);
  }
}
