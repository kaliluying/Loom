import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import {
  BUILTIN_MCP_CATALOG,
  DEFAULT_MARKET_SOURCE,
  GLOBAL_SCOPE,
  isSafeMarketSourceUrl,
  mergeRegistryEntries,
  resolveCatalogEntry,
  sanitizeMarketSources,
  validateMcpCatalogFile,
  type MarketSource,
  type McpCatalogCategory,
  type McpCatalogEntry,
} from "@loom/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import {
  IconBookOpen,
  IconCode,
  IconDatabase,
  IconGlobe,
  IconListChecks,
  IconServer,
  IconTerminal,
} from "../icons";
import { Field, Input, cx } from "../ui";
import {
  snapshotMatchesQuery,
  snapshotTimeText,
  type MarketSnapshot,
} from "../../lib/market-snapshot";
import {
  MARKET_PAGE_SIZE,
  MarketCategoryTabs,
  MarketPager,
  MarketPanelHeader,
  MarketSheet,
  useAllowInsecureMarketSources,
} from "./MarketPanelParts";

const CATEGORIES: readonly McpCatalogCategory[] = [
  "devtools",
  "web",
  "docs",
  "data",
  "productivity",
];

const { servers } = validateMcpCatalogFile(BUILTIN_MCP_CATALOG).catalog;

/** One glyph per tool family; transport falls back for uncategorized entries. */
const CATEGORY_ICONS: Record<McpCatalogCategory, typeof IconServer> = {
  devtools: IconCode,
  web: IconGlobe,
  docs: IconBookOpen,
  data: IconDatabase,
  productivity: IconListChecks,
};

function CategoryGlyph({ entry, size }: { entry: McpCatalogEntry; size: number }) {
  const category = entry.categories?.[0];
  const Icon = (category && CATEGORY_ICONS[category]) || (entry.transport === "http" ? IconServer : IconTerminal);
  return <Icon size={size} />;
}

type RemoteState = {
  status: "idle" | "loading" | "ready" | "error";
  entries: McpCatalogEntry[];
  failed: string[];
  exhausted: boolean;
  loadingMore: boolean;
};

const REMOTE_IDLE: RemoteState = {
  status: "idle",
  entries: [],
  failed: [],
  exhausted: false,
  loadingMore: false,
};

type MarketItem = McpCatalogEntry & { sourceId?: string };

const SOURCES_STORAGE_KEY = "pi.mcp-market.sources.v1";

function loadSources(allowInsecureHttp = false): MarketSource[] {
  try {
    const raw = window.localStorage?.getItem(SOURCES_STORAGE_KEY);
    return raw
      ? sanitizeMarketSources(JSON.parse(raw), { allowInsecureHttp })
      : [DEFAULT_MARKET_SOURCE];
  } catch {
    return [DEFAULT_MARKET_SOURCE];
  }
}

/**
 * The market view of the MCP settings page: browse the builtin catalog,
 * install with one click. An install only ever produces a regular user
 * server through the existing upsert path — the panel adds no write path
 * of its own, and the exact command is on screen before anything is saved.
 */
export function McpMarketPanel({
  installedIds,
  onBack,
  onInstalled,
}: {
  installedIds: readonly string[];
  onBack: () => void;
  onInstalled: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<"all" | McpCatalogCategory>("all");
  const [page, setPage] = useState(1);
  const [installFor, setInstallFor] = useState<McpCatalogEntry | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [remote, setRemote] = useState<RemoteState>(REMOTE_IDLE);
  const [catalogRetry, setCatalogRetry] = useState(0);
  const [snapshot, setSnapshot] = useState<MarketSnapshot<MarketItem> | null>(null);
  const [sources, setSources] = useState<MarketSource[]>(loadSources);
  const allowInsecureSources = useAllowInsecureMarketSources(() => setSources(loadSources(true)));
  const requestGeneration = useRef(0);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [draftSource, setDraftSource] = useState<{
    name: string;
    url: string;
    kind: MarketSource["kind"];
  }>({ name: "", url: "", kind: "registry" });

  // Every configured source is queried live (debounced); built-in picks render
  // immediately and stay as the offline floor when all sources are down.
  useEffect(() => {
    const generation = ++requestGeneration.current;
    let cancelled = false;
    const timer = setTimeout(() => {
      setRemote((current) => ({
        ...current,
        status: "loading",
        loadingMore: false,
      }));
      api
        .searchMcpMarketRegistry(search, sources)
        .then((result) => {
          if (cancelled || generation !== requestGeneration.current) return;
          const failed = result.failedSources ?? [];
          const entries = result.entries ?? [];
          setRemote({
            status: entries.length === 0 && failed.length > 0 ? "error" : "ready",
            entries,
            failed,
            exhausted: result.exhausted ?? true,
            loadingMore: false,
          });
          // The list the user was just shown is what a later failure falls
          // back to. An empty answer is not a list, and keeping it would pin
          // the pane to a stale snapshot after one success.
          if (entries.length > 0) {
            setSnapshot({ entries, at: Date.now(), query: search.trim() });
          }
        })
        .catch(() => {
          if (!cancelled && generation === requestGeneration.current) {
            setRemote({ status: "error", entries: [], failed: [], exhausted: false, loadingMore: false });
          }
        });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, sources, catalogRetry]);
  const retryCatalog = () => {
    setRemote((current) => ({ ...current, status: "loading", loadingMore: false }));
    setCatalogRetry((current) => current + 1);
  };
  const loadMore = async () => {
    if (remote.loadingMore) return;
    const generation = requestGeneration.current;
    const query = search;
    const sourceSnapshot = sources;
    setRemote((current) => ({ ...current, loadingMore: true }));
    try {
      const result = await api.searchMcpMarketRegistry(query, sourceSnapshot, { more: true });
      if (generation !== requestGeneration.current) return;
      const failed = result.failedSources ?? [];
      const entries = result.entries ?? [];
      setRemote({
        status: entries.length === 0 && failed.length > 0 ? "error" : "ready",
        entries,
        failed,
        exhausted: result.exhausted ?? true,
        loadingMore: false,
      });
      if (entries.length > 0) {
        setSnapshot({ entries, at: Date.now(), query: query.trim() });
      }
    } catch {
      if (generation === requestGeneration.current) {
        setRemote((current) => ({ ...current, loadingMore: false }));
      }
    }
  };

  const sourceName = (id?: string) =>
    id ? sources.find((source) => source.id === id)?.name : undefined;


  /**
   * The last successful list stands in only while the current query has
   * nothing of its own to show — a failure, or the retry that follows one.
   * A snapshot taken for another query never answers this one, and a `ready`
   * result with no entries is a real (empty) answer, not a failure to cover.
   */
  const snapshotForQuery = snapshotMatchesQuery(snapshot, search) ? snapshot : null;
  const showingSnapshot =
    snapshotForQuery != null &&
    remote.entries.length === 0 &&
    (remote.status === "error" || remote.status === "loading");
  const displayEntries = showingSnapshot && snapshotForQuery ? snapshotForQuery.entries : remote.entries;
  const remoteIds = useMemo(
    () => new Set(displayEntries.map((entry) => entry.id)),
    [displayEntries],
  );

  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const matches = (entry: McpCatalogEntry) => {
      if (category !== "all" && !(entry.categories ?? []).includes(category)) return false;
      if (!query) return true;
      return [entry.name, entry.description, entry.author]
        .filter(Boolean)
        .some((text) => text!.toLocaleLowerCase().includes(query));
    };
    return mergeRegistryEntries(
      servers.filter(matches),
      displayEntries.filter(matches),
    ) as MarketItem[];
  }, [displayEntries, search, category]);

  const totalPages = Math.max(1, Math.ceil(visible.length / MARKET_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const paged = useMemo(
    () => visible.slice((currentPage - 1) * MARKET_PAGE_SIZE, currentPage * MARKET_PAGE_SIZE),
    [visible, currentPage],
  );

  const openInstall = (entry: McpCatalogEntry) => {
    const prefilled: Record<string, string> = {};
    for (const spec of entry.requiredEnv ?? []) {
      if (spec.defaultValue) prefilled[spec.name] = spec.defaultValue;
    }
    setValues(prefilled);
    setInstallFor(entry);
  };

  const install = async () => {
    if (!installFor || saving) return;
    setSaving(true);
    try {
      const input = resolveCatalogEntry(installFor, values);
      await api.upsertMcpServer({ ...input, level: "global", scope: GLOBAL_SCOPE });
      showToast(t("settings.mcpMarket.installSuccess", { name: installFor.name }), {
        variant: "success",
      });
      onInstalled(installFor.id);
      setInstallFor(null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  const installSheet = installFor ? (
    <MarketSheet
      prefix="mcpm"
      titleId="mcpm-sheet-title"
      canDismiss={!saving}
      onClose={() => setInstallFor(null)}
      header={
        <div className="mcpm-sheet-head">
          <span
            className={cx("mcpm-glyph", `is-${installFor.categories?.[0] ?? "devtools"}`)}
            aria-hidden
          >
            <CategoryGlyph entry={installFor} size={18} />
          </span>
          <div>
            <h3 id="mcpm-sheet-title" className="ext-sheet-title">
              {installFor.name}
            </h3>
            <p className="ext-sheet-sub">{installFor.description}</p>
          </div>
        </div>
      }
      note={t("settings.mcpMarket.sheetNote")}
      actions={
        <>
          <button
            type="button"
            className="mcpm-install is-ghost"
            onClick={() => setInstallFor(null)}
            disabled={saving}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="mcpm-install"
            onClick={() => void install()}
            disabled={saving}
          >
            {saving ? t("common.saving") : t("settings.mcpMarket.install")}
          </button>
        </>
      }
    >
      <div className="ext-field-group">
        <div className="ext-field-label">{t("settings.mcpMarket.willRun")}</div>
        <code className="mcpm-cmd is-block">
          {installFor.transport === "http"
            ? installFor.url
            : [installFor.command, ...(installFor.args ?? [])].join(" ")}
        </code>
      </div>

      {installFor.prerequisites?.length ? (
        <p className="mcpm-note">
          <span className="mcpm-note-label">{t("settings.mcpMarket.prerequisites")}</span>
          {installFor.prerequisites.join("；")}
        </p>
      ) : null}
      {installFor.notes ? (
        <p className="mcpm-note">
          <span className="mcpm-note-label">{t("settings.mcpMarket.notes")}</span>
          {installFor.notes}
        </p>
      ) : null}

      {installFor.requiredEnv?.length ? (
        <div className="ext-field-group">
          <div className="ext-field-label">{t("settings.mcpMarket.requiredValues")}</div>
          {installFor.requiredEnv.map((spec) => (
            <Field
              key={spec.name}
              label={spec.name}
              hint={
                spec.description
                  ? `${spec.description}${spec.optional ? `（${t("settings.mcpMarket.optionalHint")}）` : ""}`
                  : spec.optional
                    ? t("settings.mcpMarket.optionalHint")
                    : undefined
              }
            >
              <Input
                value={values[spec.name] ?? ""}
                type="password"
                autoComplete="off"
                placeholder={spec.defaultValue || spec.name}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [spec.name]: event.target.value }))
                }
              />
            </Field>
          ))}
        </div>
      ) : null}
    </MarketSheet>
  ) : null;

  const removeSource = (id: string) =>
    setSources((current) => current.filter((source) => source.id !== id));

  const addSource = () => {
    const url = draftSource.url.trim();
    if (!isSafeMarketSourceUrl(url, { allowInsecureHttp: allowInsecureSources })) {
      showToast(t("settings.mcpMarket.sourceUnsafe"), { variant: "error" });
      return;
    }
    const fallbackName = url.replace(/^https:\/\//, "").split("/")[0] || url;
    setSources((current) => [
      ...current,
      {
        id: `custom-${Date.now().toString(36)}`,
        name: draftSource.name.trim() || fallbackName,
        url,
        kind: draftSource.kind,
      },
    ]);
    setDraftSource({ name: "", url: "", kind: "registry" });
  };

  const sourcesSheet = sourcesOpen ? (
    <MarketSheet
      prefix="mcpm"
      titleId="mcpm-sources-title"
      header={
        <div>
          <h3 id="mcpm-sources-title" className="ext-sheet-title">
            {t("settings.mcpMarket.manageSources")}
          </h3>
          <p className="ext-sheet-sub">{t("settings.mcpMarket.sourcesHint")}</p>
        </div>
      }
      note={t("settings.mcpMarket.sheetNote")}
      onClose={() => setSourcesOpen(false)}
      actions={
        <button type="button" className="mcpm-install is-ghost" onClick={() => setSourcesOpen(false)}>
          {t("common.close")}
        </button>
      }
    >
      <ul className="mcpm-source-list">
        {sources.map((source) => (
          <li key={source.id} className="mcpm-source">
            <span
              className={cx(
                "mcpm-glyph",
                source.kind === "registry" ? "is-devtools" : "is-docs",
              )}
              aria-hidden
            >
              {source.kind === "registry" ? <IconServer size={16} /> : <IconTerminal size={16} />}
            </span>
            <div className="mcpm-source-body">
              <span className="mcpm-name">
                {source.id === DEFAULT_MARKET_SOURCE.id
                  ? t("settings.mcpMarket.officialSource")
                  : source.name}
              </span>
              <code className="mcpm-cmd">{source.url}</code>
            </div>
            <span className="mcpm-badge">
              {source.kind === "registry"
                ? t("settings.mcpMarket.kindRegistry")
                : t("settings.mcpMarket.kindCatalog")}
            </span>
            {source.builtin ? null : (
              <button
                type="button"
                className="mcpm-install is-ghost"
                onClick={() => removeSource(source.id)}
              >
                {t("extensions.mcp.remove")}
              </button>
            )}
          </li>
        ))}
      </ul>

      <div className="mcpm-source-form">
        <Input
          value={draftSource.name}
          placeholder={t("settings.mcpMarket.namePlaceholder")}
          onChange={(event) =>
            setDraftSource((current) => ({ ...current, name: event.target.value }))
          }
        />
        <Input
          value={draftSource.url}
          placeholder={t("settings.mcpMarket.urlHint")}
          onChange={(event) =>
            setDraftSource((current) => ({ ...current, url: event.target.value }))
          }
        />
        <div className="mcpm-cats">
          {(["registry", "catalog"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              className={cx("mcpm-chip", draftSource.kind === kind && "is-active")}
              onClick={() => setDraftSource((current) => ({ ...current, kind }))}
            >
              {kind === "registry"
                ? t("settings.mcpMarket.kindRegistry")
                : t("settings.mcpMarket.kindCatalog")}
            </button>
          ))}
        </div>
        <button type="button" className="mcpm-install" onClick={addSource}>
          {t("settings.mcpMarket.addSource")}
        </button>
      </div>
    </MarketSheet>
  ) : null;

  return (
    <div className="mcpm">
      <MarketPanelHeader
        prefix="mcpm"
        backLabel={t("settings.mcpMarket.back")}
        title={t("settings.mcpMarket.title")}
        subtitle={t("settings.mcpMarket.subtitle")}
        sourcesLabel={`${t("settings.mcpMarket.manageSources")} · ${sources.length}`}
        search={search}
        searchPlaceholder={t("settings.mcpMarket.searchPlaceholder")}
        onBack={onBack}
        onOpenSources={() => setSourcesOpen(true)}
        onSearchChange={(value) => {
          setSearch(value);
          setPage(1);
        }}
      />

      <MarketCategoryTabs
        prefix="mcpm"
        ariaLabel={t("settings.mcpMarket.title")}
        categories={CATEGORIES}
        selected={category}
        labelFor={(id) =>
          id === "all"
            ? t("settings.mcpMarket.categoryAll")
            : t(`settings.mcpMarket.category.${id}`)
        }
        onSelect={(id) => {
          setCategory(id);
          setPage(1);
        }}
      />

      {remote.status === "loading" ? (
        <>
          <p className="mcpm-status" role="status">
            {t("settings.mcpMarket.remoteLoading")}
          </p>
          {showingSnapshot && snapshotForQuery ? (
            <p className="mcpm-status is-snapshot">
              {t("settings.mcpMarket.remoteStaleSnapshot", {
                time: snapshotTimeText(
                  snapshotForQuery.at,
                  i18n.resolvedLanguage ?? i18n.language,
                ),
              })}
            </p>
          ) : null}
        </>
      ) : null}
      {remote.status === "error" ? (
        <>
          <p className="mcpm-status is-error" role="status">
            {t("settings.mcpMarket.remoteError")}
            {remote.failed.length ? ` (${remote.failed.join(", ")})` : ""}
          </p>
          {showingSnapshot && snapshotForQuery ? (
            <p className="mcpm-status is-snapshot">
              {t("settings.mcpMarket.remoteStaleSnapshot", {
                time: snapshotTimeText(
                  snapshotForQuery.at,
                  i18n.resolvedLanguage ?? i18n.language,
                ),
              })}
            </p>
          ) : null}
          <button type="button" className="mcpm-install is-ghost" onClick={retryCatalog}>
            {t("settings.mcpMarket.retry")}
          </button>
        </>
      ) : null}
      {remote.status === "ready" && remote.failed.length ? (
        <>
          <p className="mcpm-status">
            {t("settings.mcpMarket.remotePartial", { names: remote.failed.join(", ") })}
          </p>
          <button
            type="button"
            className="mcpm-install is-ghost"
            disabled={remote.loadingMore}
            onClick={retryCatalog}
          >
            {t("settings.mcpMarket.retry")}
          </button>
        </>
      ) : null}

      <div className="mcpm-list" role="list">
        {paged.length === 0 ? (
          <p className="mcpm-empty">{t("settings.mcpMarket.empty")}</p>
        ) : (
          paged.map((entry, index) => {
            const installed = installedIds.includes(entry.id);
            return (
              <article
                key={entry.id}
                role="listitem"
                className="mcpm-card"
                style={{ "--stagger": Math.min(index, 8) } as CSSProperties}
              >
                <span
                  className={cx("mcpm-glyph", `is-${entry.categories?.[0] ?? "devtools"}`)}
                  aria-hidden
                >
                  <CategoryGlyph entry={entry} size={17} />
                </span>
                <div className="mcpm-card-body">
                  <div className="mcpm-card-title">
                    <span className="mcpm-name">{entry.name}</span>
                    {entry.verified ? (
                      <span className="mcpm-badge is-verified">
                        ✓ {t("settings.mcpMarket.verified")}
                      </span>
                    ) : null}
                    {remoteIds.has(entry.id) ? (
                      <span className="mcpm-badge is-remote">
                        {sourceName(entry.sourceId) ?? t("settings.mcpMarket.remoteBadge")}
                      </span>
                    ) : null}
                    {(entry.categories ?? []).slice(0, 1).map((id) => (
                      <span key={id} className="mcpm-badge">
                        {t(`settings.mcpMarket.category.${id}`)}
                      </span>
                    ))}
                  </div>
                  <code className="mcpm-cmd">
                    {entry.transport === "http"
                      ? (entry.url ?? "")
                      : [entry.command, ...(entry.args ?? [])].join(" ")}
                  </code>
                  <p className="mcpm-desc">{entry.description || entry.notes || ""}</p>
                </div>
                <div className="mcpm-card-actions">
                  <button
                    type="button"
                    className={cx("mcpm-install", installed && "is-installed")}
                    disabled={installed}
                    title={entry.homepage}
                    onClick={() => openInstall(entry)}
                  >
                    {installed
                      ? t("settings.mcpMarket.installed")
                      : t("settings.mcpMarket.install")}
                  </button>
                </div>
              </article>
            );
          })
        )}
      </div>

      {remote.status === "ready" && !remote.exhausted ? (
        <button type="button" className="mcpm-install is-ghost" disabled={remote.loadingMore} onClick={() => void loadMore()}>
          {remote.loadingMore ? t("common.loading") : t("settings.mcpMarket.loadMore")}
        </button>
      ) : null}

      <MarketPager
        prefix="mcpm"
        currentPage={currentPage}
        totalPages={totalPages}
        totalItems={visible.length}
        prevLabel={t("settings.mcpMarket.pagePrev")}
        nextLabel={t("settings.mcpMarket.pageNext")}
        pageInfo={t("settings.mcpMarket.pageInfo", {
          page: currentPage,
          pages: totalPages,
          total: visible.length,
        })}
        jumpLabel={t("settings.mcpMarket.pageJump")}
        onPageChange={setPage}
      />

      {installSheet}
      {sourcesSheet}
    </div>
  );
}
