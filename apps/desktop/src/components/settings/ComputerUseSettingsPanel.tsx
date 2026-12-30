import type {
  ComputerUseForbiddenCategory,
  ComputerUseGrantEntry,
  ComputerUseRunningApp,
  ComputerUseStatus,
} from "@loom/shared";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { type ComputerUseClient, computerUseApi } from "../../lib/computer-use-api";
import { IconRefresh, IconShield } from "../icons";
import { Badge, Button } from "../ui";
import { ComputerUseGrantForm } from "./ComputerUseGrantForm";

export type ComputerUseSettingsPanelProps = {
  client?: Pick<ComputerUseClient, "getStatus" | "requestGrant" | "revokeGrant"> &
    Partial<Pick<ComputerUseClient, "listApps" | "grantBundle">>;
};

function formatGrantedAt(timestamp: number, locale: string): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "—";
  try {
    return new Date(timestamp).toLocaleString(locale || undefined, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

function PermissionBadge({
  supported,
  granted,
  t,
}: {
  supported: boolean;
  granted: boolean;
  t: (key: string) => string;
}) {
  if (!supported) {
    return <Badge tone="neutral">{t("computerUse.settings.statusUnsupported")}</Badge>;
  }
  return granted ? (
    <Badge tone="success">{t("computerUse.settings.statusGranted")}</Badge>
  ) : (
    <Badge tone="warning">{t("computerUse.settings.statusMissing")}</Badge>
  );
}

/**
 * Settings destination for native Computer Use: system permission diagnostics,
 * per-application bundleId grants with one-click revoke, and a read-only view
 * of the hard-blocked high-risk target categories.
 */
export function ComputerUseSettingsPanel({
  client = computerUseApi,
}: ComputerUseSettingsPanelProps) {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [runningApps, setRunningApps] = useState<ComputerUseRunningApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [granting, setGranting] = useState(false);
  const [revokingKey, setRevokingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    tone: "success" | "info" | "warning";
    message: string;
  } | null>(null);

  const loadStatus = useCallback(
    async (background = false, options?: { refresh?: boolean }) => {
      if (background) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const next = options?.refresh
          ? await client.getStatus({ refresh: true })
          : await client.getStatus();
        setStatus(next);
        if (client.listApps && next.supported && next.helperAvailable) {
          const listed = await client.listApps().catch(() => ({ apps: [] }));
          setRunningApps(Array.isArray(listed?.apps) ? listed.apps : []);
        } else {
          setRunningApps([]);
        }
      } catch (err) {
        setNotice(null);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [client],
  );

  useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);

  const handleRequestGrant = useCallback(async () => {
    setGranting(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.requestGrant();
      setStatus((current) =>
        current
          ? {
              ...current,
              accessibility: result.accessibility,
              screenRecording: result.screenRecording,
            }
          : current,
      );
      if (result.error) {
        setError(result.error);
      } else if (result.accessibility && result.screenRecording) {
        setNotice({ tone: "success", message: t("computerUse.settings.grantReady") });
      } else if (result.openedSettings) {
        setNotice({
          tone: "info",
          message:
            result.settingsPane === "screenRecording"
              ? t("computerUse.settings.grantOpenedScreenRecording")
              : t("computerUse.settings.grantOpenedAccessibility"),
        });
      } else {
        setNotice({ tone: "warning", message: t("computerUse.settings.grantManualHint") });
      }
      await loadStatus(true, { refresh: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGranting(false);
    }
  }, [client, loadStatus, t]);

  const handleGrantBundle = useCallback(
    async (input: { bundleId: string; appName?: string }): Promise<boolean> => {
      if (!client.grantBundle) return false;
      setError(null);
      try {
        await client.grantBundle({
          bundleId: input.bundleId,
          ...(input.appName ? { appName: input.appName } : {}),
          capability: "computer.act",
        });
        setNotice({
          tone: "success",
          message: t("computerUse.settings.grantAdded", {
            app: input.appName || input.bundleId,
          }),
        });
        await loadStatus(true);
        return true;
      } catch (err) {
        setNotice(null);
        setError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [client, loadStatus, t],
  );

  const handleRevokeGrant = useCallback(
    async (grant: ComputerUseGrantEntry) => {
      const key = `${grant.bundleId}:${grant.capability}`;
      setRevokingKey(key);
      setError(null);
      try {
        await client.revokeGrant({
          bundleId: grant.bundleId,
          capability: grant.capability,
        });
        await loadStatus(true);
      } catch (err) {
        setNotice(null);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setRevokingKey((current) => (current === key ? null : current));
      }
    },
    [client, loadStatus],
  );

  const categoryLabel = (category: ComputerUseForbiddenCategory["category"]): string =>
    t(`computerUse.settings.forbiddenCategories.${category}`, {
      defaultValue: category,
    });

  const supported = status?.supported ?? false;
  const grants = status?.grants ?? [];
  const forbiddenCategories = status?.forbiddenCategories ?? [];

  return (
    <div className="settings-stack cu-settings">
      {error ? (
        <div className="cu-settings-error" role="alert">
          <span>{t("computerUse.settings.loadError", { message: error })}</span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void loadStatus(true, { refresh: true })}
          >
            {t("computerUse.settings.refresh")}
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div className={`cu-settings-notice cu-settings-notice--${notice.tone}`} role="status">
          <span>{notice.message}</span>
        </div>
      ) : null}

      <SettingsCard
        title={t("computerUse.settings.diagnosticsTitle")}
        description={t("computerUse.settings.diagnosticsDesc")}
        action={
          <div className="cu-settings-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || refreshing}
              onClick={() => void loadStatus(true, { refresh: true })}
            >
              <IconRefresh size={13} />
              <span>
                {refreshing
                  ? t("computerUse.settings.refreshing")
                  : t("computerUse.settings.refresh")}
              </span>
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={loading || granting || !supported}
              onClick={() => void handleRequestGrant()}
            >
              <IconShield size={13} />
              <span>
                {granting
                  ? t("computerUse.settings.requestingGrant")
                  : t("computerUse.settings.requestGrant")}
              </span>
            </Button>
          </div>
        }
      >
        {loading && !status ? (
          <SettingsRow title={t("common.loading")}>
            <span className="route-pending-indicator" aria-hidden />
          </SettingsRow>
        ) : (
          <>
            <SettingsRow
              title={t("computerUse.settings.platformSupport")}
              detail={
                !supported
                  ? t("computerUse.settings.unsupportedHint", {
                      platform: status?.platform ?? "",
                    })
                  : status?.platform
              }
            >
              <Badge tone={supported ? "success" : "neutral"}>
                {supported
                  ? t("computerUse.settings.platformSupported")
                  : t("computerUse.settings.platformUnsupported")}
              </Badge>
            </SettingsRow>

            <SettingsRow
              title={t("computerUse.settings.helperStatus")}
              description={
                supported && (!status?.accessibility || !status?.screenRecording)
                  ? t("computerUse.settings.helperIdentityHint")
                  : undefined
              }
              detail={status?.helperPath ?? t("computerUse.settings.helperPathMissing")}
            >
              <Badge tone={status?.helperAvailable ? "success" : "warning"}>
                {status?.helperAvailable
                  ? t("computerUse.settings.helperAvailable")
                  : t("computerUse.settings.helperUnavailable")}
              </Badge>
            </SettingsRow>

            <SettingsRow
              title={t("computerUse.settings.accessibility")}
              description={t("computerUse.settings.accessibilityDesc")}
            >
              <PermissionBadge
                supported={supported}
                granted={status?.accessibility === true}
                t={t}
              />
            </SettingsRow>

            <SettingsRow
              title={t("computerUse.settings.screenRecording")}
              description={t("computerUse.settings.screenRecordingDesc")}
            >
              <PermissionBadge
                supported={supported}
                granted={status?.screenRecording === true}
                t={t}
              />
            </SettingsRow>
          </>
        )}
      </SettingsCard>

      <SettingsCard
        title={t("computerUse.settings.grantsTitle")}
        description={t("computerUse.settings.grantsDesc")}
      >
        {client.grantBundle ? (
          <SettingsRow
            title={t("computerUse.settings.addGrantTitle")}
            description={t("computerUse.settings.addGrantDesc")}
          >
            <ComputerUseGrantForm
              apps={runningApps}
              disabled={!supported}
              onGrant={handleGrantBundle}
            />
          </SettingsRow>
        ) : null}
        {grants.length === 0 ? (
          <SettingsRow title={t("computerUse.settings.grantsEmpty")}>
            <span className="cu-settings-muted">—</span>
          </SettingsRow>
        ) : (
          grants.map((grant) => {
            const key = `${grant.bundleId}:${grant.capability}`;
            const revoking = revokingKey === key;
            return (
              <SettingsRow
                key={grant.id || key}
                title={grant.appName || grant.bundleId}
                detail={
                  <span className="cu-settings-grant-meta">
                    <code>{grant.bundleId}</code>
                    <span>·</span>
                    <span>{formatGrantedAt(grant.grantedAt, i18n.language)}</span>
                  </span>
                }
              >
                <div className="cu-settings-grant-actions">
                  <Badge tone="neutral">{grant.capability}</Badge>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={revoking}
                    onClick={() => void handleRevokeGrant(grant)}
                  >
                    {revoking
                      ? t("computerUse.settings.revoking")
                      : t("computerUse.settings.revoke")}
                  </Button>
                </div>
              </SettingsRow>
            );
          })
        )}
      </SettingsCard>

      <SettingsCard
        title={t("computerUse.settings.forbiddenTitle")}
        description={t("computerUse.settings.forbiddenDesc")}
      >
        <div className="cu-settings-forbidden-note">
          <IconShield size={14} />
          <span>{t("computerUse.settings.forbiddenNotice")}</span>
        </div>
        {forbiddenCategories.map((entry) => (
          <SettingsRow
            key={entry.category}
            title={categoryLabel(entry.category)}
            detail={
              entry.examples.length > 0 ? (
                <span className="cu-settings-examples">
                  {entry.examples.join(", ")}
                </span>
              ) : undefined
            }
          >
            <Badge tone="error">
              {t("computerUse.settings.forbiddenCount", { count: entry.count })}
            </Badge>
          </SettingsRow>
        ))}
      </SettingsCard>
    </div>
  );
}
