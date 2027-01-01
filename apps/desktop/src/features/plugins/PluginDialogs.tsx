import { Button, SettingsToggle, cx, portalOverlay } from "../../components/ui";
import { IconCheck, IconShield, IconSparkles, IconTriangleAlert } from "../../components/icons";
import { PluginInstallDialog } from "../../components/plugins/PluginInstallDialog";
import { PluginMigrationModal } from "../../components/plugins/PluginMigrationModal";
import { PluginSettingsSheet } from "../../components/plugins/PluginSettingsSheet";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import type { ReactNode } from "react";
import { useAppStore } from "../../stores/app-store";
import {
  RISK_LABEL_KEYS,
  RISK_TIERS,
  TEMPLATE_IDS,
  permissionLabel,
  permissionRisk,
} from "./model";
import type { PluginsPageModel } from "./usePluginsPage";

function pluginModalPortal(node: ReactNode) {
  return portalOverlay(<PluginModalBlockingHost>{node}</PluginModalBlockingHost>);
}

function PluginModalBlockingHost({ children }: { children: ReactNode }) {
  useBlockingOverlay();
  return <>{children}</>;
}

function PluginModal({
  ariaLabel,
  icon,
  title,
  subtitle,
  extra,
  cancelLabel,
  cancelDataAction,
  cancelDisabled,
  onCancel,
  confirmLabel,
  confirmDisabled,
  onConfirm,
  children,
}: {
  ariaLabel: string;
  icon: ReactNode;
  title: string;
  subtitle?: string;
  extra?: ReactNode;
  cancelLabel: string;
  cancelDataAction?: string;
  cancelDisabled?: boolean;
  onCancel: () => void;
  confirmLabel: string;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <div className="plugins-modal-backdrop" role="presentation">
      <div className="plugins-modal" role="dialog" aria-modal="true" aria-label={ariaLabel}>
        <header className="plugins-modal-head">
          <span className="plugins-modal-icon" aria-hidden>
            {icon}
          </span>
          <div>
            <h2 className="plugins-modal-title">{title}</h2>
            {subtitle ? <p className="plugins-modal-subtitle">{subtitle}</p> : null}
          </div>
        </header>
        <div className="plugins-modal-body">{children}</div>
        {extra}
        <div className="plugins-modal-actions">
          <Button
            variant="secondary"
            data-action={cancelDataAction}
            disabled={cancelDisabled}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button variant="primary" disabled={confirmDisabled} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function PluginDialogs({
  t,
  pendingInstall,
  setPendingInstall,
  pendingReview,
  setPendingReview,
  confirmReview,
  autoUpdate,
  setAutoUpdate,
  isPluginBusy,
  confirmInstall,
  installJob,
  cancelInstallDownload,
  retryInstall,
  closeInstallDialog,
  settingsPlugin,
  setSettingsPlugin,
  migrationPlugin,
  setMigrationPlugin,
  refreshPlugins,
  templatePick,
  creating,
  setTemplatePick,
  createFromTemplate,
}: PluginsPageModel) {
  return (
    <>
      {pendingReview
        ? pluginModalPortal(
            <PluginModal
              ariaLabel={t("plugins.permissionReview")}
              icon={<IconShield size={17} />}
              title={t(
                pendingReview.kind === "reload"
                  ? "plugins.devReviewNewTitle"
                  : "plugins.devReviewTitle",
                { name: pendingReview.name },
              )}
              subtitle={
                pendingReview.version
                  ? t("plugins.installingVersion", { version: pendingReview.version })
                  : undefined
              }
              cancelLabel={t("plugins.cancel")}
              onCancel={() => setPendingReview(null)}
              confirmLabel={
                isPluginBusy(pendingReview.id)
                  ? t("plugins.devReviewLoading")
                  : t("plugins.devReviewAccept")
              }
              confirmDisabled={isPluginBusy(pendingReview.id)}
              onConfirm={() => void confirmReview()}
            >
              <p className="plugins-modal-lede">{t("plugins.devReviewBody")}</p>
              <PermissionGroups
                t={t}
                permissions={pendingReview.permissions}
                newPermissions={pendingReview.addedPermissions}
              />
            </PluginModal>,
          )
        : null}
      {pendingInstall
        ? pluginModalPortal(
            <PluginModal
              ariaLabel={t("plugins.permissionReview")}
              icon={<IconShield size={17} />}
              title={t("plugins.permissionReviewTitle", { name: pendingInstall.name })}
              subtitle={
                pendingInstall.version
                  ? t("plugins.installingVersion", { version: pendingInstall.version })
                  : undefined
              }
              extra={
                <div className="plugins-switch-row">
                  <SettingsToggle
                    checked={autoUpdate}
                    label={t("plugins.enableAutoUpdateOnInstall")}
                    onChange={() => setAutoUpdate((on) => !on)}
                  />
                </div>
              }
              cancelLabel={t("plugins.cancel")}
              onCancel={() => setPendingInstall(null)}
              confirmLabel={
                isPluginBusy(pendingInstall.id)
                  ? t("plugins.installing")
                  : t("plugins.acceptInstall")
              }
              confirmDisabled={isPluginBusy(pendingInstall.id)}
              onConfirm={() => void confirmInstall()}
            >
              <p className="plugins-modal-lede">{t("plugins.permissionReviewBody")}</p>
              <PermissionGroups
                t={t}
                permissions={pendingInstall.permissions}
                newPermissions={pendingInstall.newPermissions}
              />
            </PluginModal>,
          )
        : null}
      {installJob ? (
        <PluginInstallDialog
          job={installJob}
          onCancel={cancelInstallDownload}
          onRetry={retryInstall}
          onClose={closeInstallDialog}
        />
      ) : null}
      {settingsPlugin ? (
        <PluginSettingsSheet
          plugin={settingsPlugin}
          platform={(window.loom?.platform ?? "darwin") as "darwin" | "win32" | "linux"}
          onClose={() => setSettingsPlugin(null)}
          onSaved={async () => {
            await refreshPlugins();
            const updated = useAppStore
              .getState()
              .plugins.find((plugin) => plugin.id === settingsPlugin.id);
            if (updated) setSettingsPlugin(updated);
          }}
        />
      ) : null}
      {migrationPlugin ? (
        <PluginMigrationModal
          plugin={migrationPlugin}
          onClose={() => setMigrationPlugin(null)}
        />
      ) : null}
      {templatePick
        ? pluginModalPortal(
            <PluginModal
              ariaLabel={t("plugins.newFromTemplateTitle")}
              icon={<IconSparkles size={17} />}
              title={t("plugins.newFromTemplateTitle")}
              cancelLabel={t("plugins.cancel")}
              cancelDataAction="cancel"
              cancelDisabled={creating}
              onCancel={() => setTemplatePick(null)}
              confirmLabel={
                creating
                  ? t("plugins.newFromTemplateCreating")
                  : t("plugins.newFromTemplateCreate")
              }
              confirmDisabled={creating}
              onConfirm={() => void createFromTemplate(templatePick)}
            >
              <div
                className="plugins-template-list"
                role="radiogroup"
                aria-label={t("plugins.newFromTemplateTitle")}
              >
                {TEMPLATE_IDS.map((template) => {
                  const active = templatePick === template;
                  return (
                    <button
                      key={template}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={cx("plugins-template", active && "active")}
                      onClick={() => setTemplatePick(template)}
                    >
                      <span className="plugins-template-mark" aria-hidden>
                        {active ? <IconCheck size={13} /> : null}
                      </span>
                      <span className="plugins-template-copy">
                        <strong className="plugins-template-name">
                          {t(`plugins.templateName.${template}`)}
                        </strong>
                        <span className="plugins-template-body">
                          {t(`plugins.templateBody.${template}`)}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </PluginModal>,
          )
        : null}
    </>
  );
}

/**
/**
 * One permission list, shared by the install review and the development review:
 * both answer the same question, so they must not drift into two renderings of
 * the same risk data.
 */
function PermissionGroups({
  t,
  permissions,
  newPermissions,
}: {
  t: PluginsPageModel["t"];
  permissions: string[];
  newPermissions: string[];
}) {
  if (!permissions.length) {
    return <p className="plugins-modal-lede">{t("plugins.noPermissions")}</p>;
  }
  return (
    <>
      {RISK_TIERS.map((tier) => {
        const scoped = permissions.filter(
          (permission) => permissionRisk(permission) === tier,
        );
        if (!scoped.length) return null;
        return (
          <div key={tier} className={cx("plugins-risk-group", `risk-${tier}`)}>
            <div className="plugins-risk-head">
              {tier === "high" ? (
                <IconTriangleAlert size={13} />
              ) : (
                <IconShield size={13} />
              )}
              {t(RISK_LABEL_KEYS[tier])}
              <span className="plugins-risk-count">{scoped.length}</span>
            </div>
            <ul className="plugins-perm-list is-plain">
              {scoped.map((permission) => (
                <li key={permission}>
                  <span className="plugins-perm-copy">
                    <strong>
                      {permissionLabel(permission, t)}
                      {newPermissions.includes(permission) ? (
                        <span className="plugins-tag is-update">
                          {t("plugins.newPermission")}
                        </span>
                      ) : null}
                    </strong>
                    <span>
                      {t(`plugins.permissionHelp.${permission}`, {
                        defaultValue: permission,
                      })}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </>
  );
}
