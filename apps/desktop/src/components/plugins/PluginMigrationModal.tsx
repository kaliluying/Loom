import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PluginSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import { useAppStore } from "../../stores/app-store";
import { IconPlug, IconX } from "../icons";
import { SettingsMenuSelect } from "../settings/SettingsMenuSelect";
import { Button, TooltipButton, cx, portalOverlay } from "../ui";

type MigrationTab = "sessions" | "models" | "mcp" | "skills";

type MigrationCandidate = {
  source: string;
  externalId?: string;
  id?: string;
  title?: string;
  name?: string;
  messageCount?: number | null;
  projectPath?: string;
  hasSecret?: boolean;
  baseUrl?: string;
  apiStyle?: string;
  modelIds?: string[];
  transport?: string;
  disabled?: boolean;
  url?: string;
  command?: string;
  args?: string[];
  description?: string;
  sourcePath?: string;
};

type TabState = {
  scanned: boolean;
  items: MigrationCandidate[];
  selected: string[];
  status: string | null;
};

type InitPayload = {
  workspace?: { path?: string; name?: string } | null;
};

type ScanPayload = {
  denied?: boolean;
  sessions?: MigrationCandidate[];
  providers?: MigrationCandidate[];
  candidates?: MigrationCandidate[];
};

type ImportPayload = {
  imported?: number;
  skipped?: number;
  failed?: number;
};

const EMPTY_TAB: TabState = { scanned: false, items: [], selected: [], status: null };

function candidateKey(tab: MigrationTab, item: MigrationCandidate): string {
  return tab === "sessions" || tab === "models"
    ? `${item.source}:${item.externalId ?? ""}`
    : `${item.source}:${item.id ?? ""}`;
}

export function PluginMigrationModal({
  plugin,
  onClose,
}: {
  plugin: PluginSummary;
  onClose: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<MigrationTab>("sessions");
  const [busy, setBusy] = useState(false);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [scope, setScope] = useState<"global" | "project">("global");
  const [skillMode, setSkillMode] = useState<"copy" | "link">("copy");
  const [tabs, setTabs] = useState<Record<MigrationTab, TabState>>({
    sessions: { ...EMPTY_TAB },
    models: { ...EMPTY_TAB },
    mcp: { ...EMPTY_TAB },
    skills: { ...EMPTY_TAB },
  });

  useEffect(() => {
    let active = true;
    void api
      .invokeMigrationPlugin<InitPayload>("migration.init")
      .then((res) => {
        if (!active) return;
        const path = typeof res?.workspace?.path === "string" && res.workspace.path ? res.workspace.path : null;
        setWorkspacePath(path);
        if (!path) setScope("global");
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [plugin.id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const current = tabs[activeTab];
  const selectedSet = new Set(current.selected);
  const allSelected = current.items.length > 0 && current.selected.length === current.items.length;

  const updateTab = (tab: MigrationTab, updater: (prev: TabState) => TabState) => {
    setTabs((prev) => ({ ...prev, [tab]: updater(prev[tab]) }));
  };

  const scanCurrent = async () => {
    const tab = activeTab;
    setBusy(true);
    updateTab(tab, (prev) => ({ ...prev, status: null }));
    try {
      const channel =
        tab === "sessions"
          ? "migration.scanSessions"
          : tab === "models"
            ? "migration.scanModels"
            : tab === "mcp"
              ? "migration.scanMcp"
              : "migration.scanSkills";
      const res = await api.invokeMigrationPlugin<ScanPayload>(channel, {
        projectPath: workspacePath ?? undefined,
      });
      if (res?.denied) {
        updateTab(tab, (prev) => ({ ...prev, status: t("plugins.migration.denied") }));
        return;
      }
      const items =
        tab === "sessions"
          ? res?.sessions ?? []
          : tab === "models"
            ? res?.providers ?? []
            : res?.candidates ?? [];
      updateTab(tab, () => ({
        scanned: true,
        items,
        selected: [],
        status: null,
      }));
    } catch (error) {
      updateTab(tab, (prev) => ({
        ...prev,
        status: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setBusy(false);
    }
  };

  const importCurrent = async () => {
    const tab = activeTab;
    const tabState = tabs[tab];
    const picked = new Set(tabState.selected);
    if (picked.size === 0) return;

    setBusy(true);
    try {
      const items = tabState.items
        .filter((item) => picked.has(candidateKey(tab, item)))
        .map((item) =>
          tab === "sessions" || tab === "models"
            ? { source: item.source, externalId: item.externalId }
            : { source: item.source, id: item.id },
        );
      const channel =
        tab === "sessions"
          ? "migration.importSessions"
          : tab === "models"
            ? "migration.importModels"
            : tab === "mcp"
              ? "migration.importMcp"
              : "migration.importSkills";
      const res = await api.invokeMigrationPlugin<ImportPayload>(channel, {
        items,
        level: scope,
        mode: skillMode,
        projectPath: scope === "project" ? (workspacePath ?? undefined) : undefined,
      });
      const imported = Number(res?.imported ?? 0);
      const skipped = Number(res?.skipped ?? 0);
      const failed = Number(res?.failed ?? 0);
      updateTab(tab, (prev) => ({
        ...prev,
        status: t("plugins.migration.summary", { imported, skipped, failed }),
      }));
      if (imported > 0) {
        if (tab === "sessions") {
          void useAppStore.getState().refreshSessions();
        } else if (tab === "models") {
          void useAppStore.getState().refreshProviders();
        }
      }
    } catch (error) {
      updateTab(tab, (prev) => ({
        ...prev,
        status: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setBusy(false);
    }
  };

  const tabItems: Array<{ id: MigrationTab; label: string }> = [
    { id: "sessions", label: t("plugins.migration.tabSessions") },
    { id: "models", label: t("plugins.migration.tabModels") },
    { id: "mcp", label: t("plugins.migration.tabMcp") },
    { id: "skills", label: t("plugins.migration.tabSkills") },
  ];

  const metaForItem = (item: MigrationCandidate): string => {
    if (activeTab === "sessions") {
      const countText =
        item.messageCount == null ? null : t("plugins.migration.messages", { count: item.messageCount });
      return [countText, item.projectPath].filter(Boolean).join(" · ");
    }
    if (activeTab === "models") {
      return [item.baseUrl, item.apiStyle, (item.modelIds ?? []).slice(0, 4).join(", ")]
        .filter(Boolean)
        .join(" · ");
    }
    if (activeTab === "mcp") {
      return item.transport === "http"
        ? (item.url ?? "")
        : [item.command, ...(item.args ?? [])].filter(Boolean).join(" ");
    }
    return [item.description, item.sourcePath].filter(Boolean).join(" · ");
  };

  const scopeOptions = [
    { id: "global", label: t("plugins.migration.scopeGlobal") },
    ...(workspacePath
      ? [{ id: "project", label: t("plugins.migration.scopeProject") }]
      : []),
  ];

  const modeOptions = [
    { id: "copy", label: t("plugins.migration.modeCopy") },
    { id: "link", label: t("plugins.migration.modeLink") },
  ];

  return portalOverlay(
    <div
      className="plugins-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="plugins-modal plugins-migration-modal"
        role="dialog"
        aria-modal="true"
        aria-label={plugin.name}
      >
        <header className="plugins-modal-head">
          <span className="plugins-modal-icon" aria-hidden>
            <IconPlug size={17} />
          </span>
          <div className="plugins-settings-heading">
            <h2 className="plugins-modal-title">{plugin.name}</h2>
            <p className="plugins-modal-subtitle">{t("plugins.migration.subtitle")}</p>
          </div>
          <TooltipButton
            type="button"
            className="plugins-icon-btn"
            tooltip={t("plugins.migration.close")}
            ariaLabel={t("plugins.migration.close")}
            onClick={onClose}
            disabled={busy}
          >
            <IconX size={15} />
          </TooltipButton>
        </header>

        <div className="plugins-migration-tabs" role="tablist">
          {tabItems.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={cx("plugins-migration-tab", activeTab === tab.id && "is-active")}
              disabled={busy}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="plugins-migration-toolbar">
          <label className="plugins-migration-select-all">
            <input
              type="checkbox"
              checked={allSelected}
              disabled={busy || current.items.length === 0}
              onChange={(event) => {
                const checked = event.target.checked;
                updateTab(activeTab, (prev) => ({
                  ...prev,
                  selected: checked ? prev.items.map((item) => candidateKey(activeTab, item)) : [],
                }));
              }}
            />
            <span>{t("plugins.migration.selectAll")}</span>
          </label>
          {current.scanned ? (
            <span className="plugins-migration-count">
              {t("plugins.migration.found", { count: current.items.length })}
              {current.selected.length > 0
                ? ` · ${t("plugins.migration.selected", { count: current.selected.length })}`
                : ""}
            </span>
          ) : null}

          <div className="plugins-migration-controls">
            {activeTab === "mcp" || activeTab === "skills" ? (
              <SettingsMenuSelect
                label={t("plugins.migration.scope")}
                value={workspacePath ? scope : "global"}
                onChange={(value) => setScope(value === "project" ? "project" : "global")}
                options={scopeOptions}
              />
            ) : null}
            {activeTab === "skills" ? (
              <SettingsMenuSelect
                label={t("plugins.migration.mode")}
                value={skillMode}
                onChange={(value) => setSkillMode(value === "link" ? "link" : "copy")}
                options={modeOptions}
              />
            ) : null}
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void scanCurrent()}>
              {busy ? t("plugins.migration.scanning") : t("plugins.migration.scan")}
            </Button>
          </div>
        </div>

        <div className="plugins-modal-body plugins-migration-body">
          {current.status ? (
            <div className="plugins-migration-status" role="status" aria-live="polite">
              {current.status}
            </div>
          ) : null}

          {current.items.length === 0 ? (
            <div className="plugins-migration-empty">
              {current.scanned ? t("plugins.migration.empty") : t("plugins.migration.idle")}
            </div>
          ) : (
            <div className="plugins-migration-list" role="list">
              {current.items.map((item) => {
                const key = candidateKey(activeTab, item);
                const checked = selectedSet.has(key);
                const label = item.title || item.name || item.id || item.externalId || key;
                const meta = metaForItem(item);
                return (
                  <label key={key} role="listitem" className="plugins-migration-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(event) => {
                        const nextChecked = event.target.checked;
                        updateTab(activeTab, (prev) => {
                          const next = new Set(prev.selected);
                          if (nextChecked) next.add(key);
                          else next.delete(key);
                          return { ...prev, selected: [...next] };
                        });
                      }}
                    />
                    <div className="plugins-migration-row-body">
                      <div className="plugins-migration-row-title">
                        <span>{label}</span>
                        <span className="plugins-migration-badge">{item.source}</span>
                        {activeTab === "models" ? (
                          <span className="plugins-migration-badge">
                            {item.hasSecret ? t("plugins.migration.hasKey") : t("plugins.migration.noKey")}
                          </span>
                        ) : null}
                        {activeTab === "mcp" && item.transport ? (
                          <span className="plugins-migration-badge">{item.transport}</span>
                        ) : null}
                        {activeTab === "mcp" && item.disabled ? (
                          <span className="plugins-migration-badge">{t("plugins.migration.disabled")}</span>
                        ) : null}
                      </div>
                      {meta ? <div className="plugins-migration-row-meta">{meta}</div> : null}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="plugins-modal-actions">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("plugins.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={busy || current.selected.length === 0}
            onClick={() => void importCurrent()}
          >
            {busy ? t("plugins.migration.importing") : t("plugins.migration.importSelected")}
          </Button>
        </div>
      </div>
    </div>,
  );
}
