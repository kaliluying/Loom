import { useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import type { LiveStatus } from "@pi-desktop/shared";
import { liveReadinessMessage, selectedLiveBinding } from "./live-voice-presentation.js";

export function LiveVoicePreparation({ t, status, workSessionId, onClose, onOpenSettings, onStart, closeButton, settingsButton, checkbox, startButton }: {
  t: TFunction;
  status: LiveStatus | null;
  workSessionId?: string;
  onClose: () => void;
  onOpenSettings: () => void;
  onStart: (input: { workSessionId?: string; shareSelectedSessionContext: boolean }) => void;
  closeButton: ReactNode;
  settingsButton: (onClick: () => void) => ReactNode;
  checkbox: (input: { checked: boolean; label: string; onChange: (checked: boolean) => void }) => ReactNode;
  startButton: (input: { disabled: boolean; onClick: () => void; label: string }) => ReactNode;
}) {
  const [shareSelectedSessionContext, setShareSelectedSessionContext] = useState(false);
  const binding = selectedLiveBinding(status);
  const readinessMessage = liveReadinessMessage(status);

  return (
    <section className="live-voice-preparation">
      <div className="live-voice-panel-heading">
        <strong>{t("liveVoice.prepareCall")}</strong>
        {closeButton}
      </div>
      <div className="live-voice-service-row">
        <div className="live-voice-service-label">
          <span className="live-voice-hint">{t("liveVoice.provider")}</span>
          <strong>{binding?.providerLabel ?? t("liveVoice.chooseProvider")}</strong>
        </div>
        {settingsButton(() => { onClose(); onOpenSettings(); })}
      </div>
      {/* Only a blocking cause earns a line here: the panel states what the call
          will do and what it will not share through its own controls, so a
          paragraph of prose above Start would only push Start out of reach. */}
      {readinessMessage ? <p className="live-voice-hint" role="status">{t(readinessMessage)}</p> : null}
      <div className="live-voice-work-setup">
        {checkbox({
          checked: shareSelectedSessionContext,
          label: t("liveVoice.shareContext"),
          onChange: setShareSelectedSessionContext,
        })}
      </div>
      {startButton({
        disabled: Boolean(readinessMessage),
        onClick: () => {
          onStart({ ...(workSessionId ? { workSessionId } : {}), shareSelectedSessionContext });
          onClose();
        },
        label: t("liveVoice.start"),
      })}
    </section>
  );
}
