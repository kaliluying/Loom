import type { ComputerUseRunningApp } from "@loom/shared";
import { normalizeComputerUseBundleId } from "@loom/shared";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui";

export type ComputerUseGrantFormProps = {
  apps: ComputerUseRunningApp[];
  disabled?: boolean;
  onGrant: (input: { bundleId: string; appName?: string }) => Promise<boolean | undefined> | Promise<void>;
};

/**
 * Inline form inside Settings → Authorized applications allowing users to
 * pre-authorize a running non-forbidden app or enter a bundleId manually.
 */
export function ComputerUseGrantForm({
  apps,
  disabled = false,
  onGrant,
}: ComputerUseGrantFormProps) {
  const { t } = useTranslation();
  const [selectedBundleId, setSelectedBundleId] = useState("");
  const [manualBundleId, setManualBundleId] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const effectiveBundleId = normalizeComputerUseBundleId(
    manualBundleId.trim() ? manualBundleId : selectedBundleId,
  );
  const selectedApp = apps.find(
    (app) => normalizeComputerUseBundleId(app.bundleId) === effectiveBundleId,
  );

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveBundleId || submitting || disabled) return;
    setSubmitting(true);
    try {
      const ok = await onGrant({
        bundleId: effectiveBundleId,
        ...(selectedApp?.name ? { appName: selectedApp.name } : {}),
      });
      if (ok !== false) {
        setManualBundleId("");
        setSelectedBundleId("");
      }
    } catch {
      // Keep user input when grant fails so they can correct or retry.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="cu-settings-grant-form" onSubmit={(e) => void handleSubmit(e)}>
      {apps.length > 0 ? (
        <select
          className="cu-settings-select"
          aria-label={t("computerUse.settings.addGrantSelectLabel")}
          value={selectedBundleId}
          disabled={disabled || submitting}
          onChange={(e) => {
            setSelectedBundleId(e.target.value);
            if (e.target.value) setManualBundleId("");
          }}
        >
          <option value="">{t("computerUse.settings.addGrantSelectPlaceholder")}</option>
          {apps.map((app) => (
            <option key={`${app.bundleId}:${app.pid}`} value={app.bundleId}>
              {app.name} ({app.bundleId})
            </option>
          ))}
        </select>
      ) : null}
      <input
        type="text"
        className="cu-settings-input"
        aria-label={t("computerUse.settings.addGrantInputLabel")}
        placeholder={t("computerUse.settings.addGrantInputPlaceholder")}
        value={manualBundleId}
        disabled={disabled || submitting}
        onChange={(e) => {
          setManualBundleId(e.target.value);
          if (e.target.value.trim()) setSelectedBundleId("");
        }}
      />
      <Button
        type="submit"
        variant="secondary"
        size="sm"
        disabled={disabled || submitting || !effectiveBundleId}
      >
        {submitting
          ? t("computerUse.settings.addingGrant")
          : t("computerUse.settings.addGrant")}
      </Button>
    </form>
  );
}
