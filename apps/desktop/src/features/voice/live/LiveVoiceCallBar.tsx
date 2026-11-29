import { type ReactNode, type RefObject } from "react";
import type { TFunction } from "i18next";
import type { LiveVoiceSnapshot } from "./live-call-controller";
import { liveVoiceMode, type liveVoiceIssue } from "./live-voice-presentation";

type CallBarProps = {
  t: TFunction;
  snapshot: LiveVoiceSnapshot;
  issue: ReturnType<typeof liveVoiceIssue>;
  /**
   * True while the bound work session waits on a decision the user has to make
   * elsewhere. The widget window has no session store, so the owner frame
   * reports this instead of the bar deriving it (live-work-decision).
   */
  decisionWaiting: boolean;
  detailsOpen: boolean;
  detailsRef: RefObject<HTMLButtonElement | null>;
  actionPending: "mute" | "playback" | null;
  onCancel: () => void;
  onMute: () => void;
  onEnd: () => void;
  onDetails: () => void;
  onResume: () => void;
  onSettings: () => void;
  onDismiss: () => void;
  icon: (name: "waveform" | "close" | "volume" | "mic" | "micOff" | "phoneOff" | "info" | "settings", active?: boolean) => ReactNode;
  iconButton: (input: { tooltip: string; className?: string; disabled?: boolean; pressed?: boolean; expanded?: boolean; buttonRef?: RefObject<HTMLButtonElement | null>; onClick: () => void; icon: ReactNode }) => ReactNode;
};

/**
 * The compact call bar, drawn by the docked widget window from the state main
 * pushes. It is presentation only — the widget owns no media and is not the
 * call owner, so every button forwards an action instead of reaching a
 * controller — and it is the only call chrome the user sees. A failure that
 * outlives a toast is therefore drawn in place next to its verbatim `LIVE_*`
 * code, because nothing else on screen could name it.
 */
export function LiveVoiceCallBar({
  t, snapshot, issue, decisionWaiting, detailsOpen, detailsRef, actionPending,
  onCancel, onMute, onEnd, onDetails, onResume, onSettings, onDismiss,
  icon, iconButton,
}: CallBarProps) {
  const mode = liveVoiceMode(snapshot);
  const call = snapshot.call;
  const status = mode === "stopping" ? "liveVoice.phase.closing"
    : mode === "connecting" ? "liveVoice.phase.connecting"
      : mode === "reconnecting" ? "liveVoice.phase.reconnecting"
        : mode === "idle" ? "liveVoice.phase.failed"
          : call?.muted ? "liveVoice.muted"
            : call?.userSpeaking ? "liveVoice.userSpeaking"
              : call?.assistantSpeaking ? "liveVoice.assistantSpeaking"
                : "liveVoice.phase.connected";
  const unmute = call?.muted !== false;
  const speaking = mode === "connected" && (call?.assistantSpeaking || (call?.userSpeaking && !call.muted));
  return (
    <div className="live-voice-call-bar" data-state={mode}>
      <div className="live-voice-call-row">
        <div className="live-voice-call-status" role="status" aria-live="polite" aria-atomic="true">
          {mode === "connecting" || mode === "reconnecting" || mode === "stopping"
            ? <span className="voice-spinner" aria-hidden="true" />
             : icon("waveform", speaking)}
          <span><strong>{t("liveVoice.title")}</strong><span className="live-voice-status-text"> · {t(status)}</span></span>
        </div>
        <div className="live-voice-call-actions">
          {mode === "connecting" ? (
            {iconButton({ tooltip: t("common.cancel"), onClick: onCancel, icon: icon("close") })}
          ) : null}
          {mode === "connected" || mode === "reconnecting" ? (
            <>
              {call?.playbackBlocked ? (
                {iconButton({ tooltip: t("liveVoice.resumePlayback"), className: "live-voice-resume", disabled: actionPending === "playback", onClick: onResume, icon: icon("volume") })}
              ) : null}
              {mode === "connected" ? (
                {iconButton({ tooltip: t(unmute ? "liveVoice.unmute" : "liveVoice.mute"), className: unmute ? "live-voice-muted" : undefined, pressed: call?.muted ?? true, disabled: actionPending === "mute", onClick: onMute, icon: icon(unmute ? "micOff" : "mic") })}
              ) : null}
              {iconButton({ tooltip: t("liveVoice.end"), className: "live-voice-end", onClick: onEnd, icon: icon("phoneOff") })}
            </>
          ) : null}
          {(mode === "connected" || mode === "reconnecting" || mode === "idle") && call ? (
            {iconButton({ tooltip: t("liveVoice.details"), buttonRef: detailsRef, expanded: detailsOpen, onClick: onDetails, icon: icon("info") })}
          ) : null}
          {mode === "idle" ? (
            <>
              {iconButton({ tooltip: t("errors.action.openSettings"), onClick: onSettings, icon: icon("settings") })}
              {issue?.code !== "LIVE_MEDIA_RELEASE_UNCONFIRMED" ? (
                {iconButton({ tooltip: t("errors.action.dismiss"), onClick: onDismiss, icon: icon("close") })}
              ) : null}
            </>
          ) : null}
        </div>
      </div>
      {issue ? (
        <p className={issue.warning ? "live-voice-feedback live-voice-hint" : "live-voice-feedback live-voice-error"} role={issue.warning ? "status" : "alert"}>
          {t(issue.message)}
          {/* The localized sentence alone cannot say whether authentication,
              entitlement or the transport failed; the allow-listed code can,
              and it is what a log line or bug report needs. Raw provider text
              never reaches this bar (live-voice spec). */}
          <code className="live-voice-error-code">{issue.code}</code>
        </p>
      ) : null}
      {decisionWaiting && (mode === "connected" || mode === "reconnecting") ? (
        <p className="live-voice-feedback live-voice-hint" role="status">{t("liveVoice.decisionWaiting")}</p>
      ) : null}
    </div>
  );
}
