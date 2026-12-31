import { useTranslation } from "react-i18next";
import { useComputerUseActivity } from "../hooks/useComputerUseActivity";
import type { ComputerUseClient } from "../lib/computer-use-api";
import { IconStop } from "./icons";
import { Button } from "./ui";

export type ComputerUseBannerProps = {
  activeSessionId?: string | null;
  client?: Pick<ComputerUseClient, "onActivity" | "abortActive">;
};

/**
 * Floating real-time status bar shown whenever the agent is controlling an app
 * in the background. Completely hidden when inactive so idle workspaces stay
 * uncluttered.
 */
export function ComputerUseBanner({
  activeSessionId,
  client,
}: ComputerUseBannerProps) {
  const { t } = useTranslation();
  const { activity, aborting, abortError, abortActive } = useComputerUseActivity(
    activeSessionId,
    client,
  );

  if (!activity?.active || activity.hudActive === true) {
    return null;
  }

  const appName = activity.appName || activity.bundleId || t("computerUse.banner.unknownApp");
  const toolName = activity.toolName || t("computerUse.banner.unknownTool");
  const phase = activity.phase === "observe" ? "observe" : "act";
  const statusText =
    phase === "observe"
      ? t("computerUse.banner.observing", { appName, toolName })
      : t("computerUse.banner.controlling", { appName, toolName });

  return (
    <div
      className="cu-banner no-drag"
      role="status"
      aria-live="polite"
      data-cu-session={activity.sessionId}
      data-cu-phase={phase}
    >
      <span className="cu-banner-dot" aria-hidden />
      <span className="cu-banner-text">{statusText}</span>
      {abortError ? (
        <span className="cu-banner-error" role="alert">
          {t("computerUse.banner.abortFailed")}
        </span>
      ) : null}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="cu-banner-abort"
        disabled={aborting}
        onClick={() => void abortActive()}
        aria-label={t("computerUse.banner.abortAria", { appName })}
      >
        <IconStop size={11} />
        <span>
          {aborting ? t("computerUse.banner.aborting") : t("computerUse.banner.abort")}
        </span>
      </Button>
    </div>
  );
}
