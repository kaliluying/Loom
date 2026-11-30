import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TFunction } from "i18next";
import { IconClose, IconPlay, IconSettings, IconWaveform } from "../../../../../../../../apps/desktop/src/components/icons";
import { AnchoredMenu } from "../../../../../../../../apps/desktop/src/components/settings/AnchoredMenu";
import { Button, Checkbox, TooltipButton } from "../../../../../../../../apps/desktop/src/components/ui";
import { PortalVisibilityContext } from "../../../../../../../../apps/desktop/src/lib/portal-visibility";
import { getLiveCallController } from "./live-call-controller";
import { hasUnconfirmedMediaRelease, liveVoiceMode } from "@pi-desktop/voice/ui";
import { LiveVoicePreparation } from "@pi-desktop/voice/ui";
import "@pi-desktop/voice/voice.css";

export function LiveVoiceControls({ t, workSessionId, onOpenSettings }: {
  t: TFunction;
  workSessionId?: string;
  onOpenSettings: () => void;
}) {
  const controller = getLiveCallController();
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const visible = useContext(PortalVisibilityContext);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mode = liveVoiceMode(snapshot);
  const previousMode = useRef(mode);
  const releaseUnconfirmed = hasUnconfirmedMediaRelease(snapshot);
  const available = visible && snapshot.status?.enabled === true && mode === "idle" && !releaseUnconfirmed;
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!available) setOpen(false);
    if (available && previousMode.current !== "idle" && document.activeElement === document.body) {
      triggerRef.current?.focus();
    }
    previousMode.current = mode;
  }, [available, mode]);

  if (!available) return null;

  return (
    <AnchoredMenu
      open={open}
      onClose={close}
      role="dialog"
      label={t("liveVoice.prepareCall")}
      side="top"
      className="live-voice-control"
      menuClassName="live-voice-popup"
      anchorRef={triggerRef}
      trigger={() => (
        <TooltipButton
          ref={triggerRef}
          type="button"
          className="icon-btn icon-btn-square"
          tooltip={t("liveVoice.title")}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <IconWaveform size={15} aria-hidden="true" />
        </TooltipButton>
      )}
    >
      <LiveVoicePreparation
        t={t}
        status={snapshot.status}
        workSessionId={workSessionId}
        onClose={close}
        onOpenSettings={onOpenSettings}
        onStart={(input) => { void getLiveCallController().start({ ...(input.workSessionId ? { workTarget: { workSessionId: input.workSessionId } } : {}), shareSelectedSessionContext: input.shareSelectedSessionContext }).catch(() => undefined); }}
        closeButton={<TooltipButton type="button" className="icon-btn icon-btn-square" tooltip={t("common.close")} onClick={close}><IconClose size={15} aria-hidden="true" /></TooltipButton>}
        settingsButton={(onClick) => <TooltipButton type="button" className="icon-btn icon-btn-square" tooltip={t("errors.action.openSettings")} onClick={onClick}><IconSettings size={16} aria-hidden="true" /></TooltipButton>}
        checkbox={({ checked, label, onChange }) => <Checkbox checked={checked} label={label} onChange={(event) => onChange(event.currentTarget.checked)} />}
        startButton={({ disabled, onClick, label }) => <Button type="button" variant="primary" className="live-voice-start" disabled={disabled} onClick={onClick}><IconPlay size={16} aria-hidden="true" />{label}</Button>}
      />
    </AnchoredMenu>
  );
}
