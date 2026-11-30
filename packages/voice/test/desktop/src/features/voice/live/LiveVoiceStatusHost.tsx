import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { LiveVoiceWidgetAction } from "@pi-desktop/shared";
import { IconClose, IconExternal } from "../../../../../../../../apps/desktop/src/components/icons";
import { AnchoredMenu } from "../../../../../../../../apps/desktop/src/components/settings/AnchoredMenu";
import { Button, Panel, TooltipButton } from "../../../../../../../../apps/desktop/src/components/ui";
import { headAsk } from "../../../../../../../../apps/desktop/src/lib/pending-asks";
import { headPermission } from "../../../../../../../../apps/desktop/src/lib/pending-permissions";
import { useAppStore } from "../../../../../../../../apps/desktop/src/stores/app-store";
import { formatWorkSessionLabel } from "@pi-desktop/voice/ui";
import { getLiveCallController } from "./live-call-controller";
import { liveVoiceApi } from "@pi-desktop/voice/ui";
import { liveWorkDecision, operationAwaitsDecision } from "@pi-desktop/voice/ui";
import { liveVoiceIssue, liveVoiceMode } from "@pi-desktop/voice/ui";
import { LiveVoiceDetails } from "@pi-desktop/voice/ui";
import "@pi-desktop/voice/voice.css";

/**
 * The main window's half of the call chrome.
 *
 * The call cannot move to the widget window: this frame owns the microphone,
 * the media, the provider transport and the call-scoped work. So the docked
 * widget draws the compact bar and forwards each press, and this host runs the
 * action with the real controller — including the failures only this frame can
 * observe, which it reports so the widget can name them in place — and keeps the
 * details surface, whose provider, transcript and work targets come from this
 * window's store.
 */
export function LiveVoiceStatusHost({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const controller = getLiveCallController();
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [actionFailure, setActionFailure] = useState<{ callId?: string; code: string } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const snapshotRef = useRef(snapshot);
  const mode = liveVoiceMode(snapshot);
  const callId = snapshot.call?.callId;
  snapshotRef.current = snapshot;
  // A refused action is local to this frame: the call view never carries it, so
  // it is folded into the issue the widget is told to draw.
  const issue = liveVoiceIssue(actionFailure && actionFailure.callId === callId
    ? { ...snapshot, errorCode: snapshot.errorCode ?? actionFailure.code }
    : snapshot);

  useEffect(() => {
    setDetailsOpen(false);
    setActionFailure(null);
  }, [callId]);

  useEffect(() => {
    if (mode === "stopping" || mode === "idle") setDetailsOpen(false);
  }, [mode]);

  // The bound work session can wait on a decision the user has to make in that
  // session's own card, while the user is looking at the widget instead. Those
  // queues live in this window's store and the widget window has none, so the
  // waiting flag is reported with the failure code below.
  const boundSessionId = snapshot.call?.workBinding?.workSessionId;
  const planCheckpoints = useAppStore((state) => state.planCheckpoints);
  const pendingPermissions = useAppStore((state) => state.pendingPermissions);
  const pendingAsks = useAppStore((state) => state.pendingAsks);
  const decisionWaiting = useMemo(
    () => Boolean(liveWorkDecision({
      sessionId: boundSessionId,
      awaiting: operationAwaitsDecision(snapshot.call?.workOperations, boundSessionId),
      ask: headAsk(pendingAsks, boundSessionId),
      permission: headPermission(pendingPermissions, boundSessionId),
      planCheckpoints,
    })),
    [boundSessionId, snapshot.call?.workOperations, pendingAsks, pendingPermissions, planCheckpoints],
  );

  // The widget window is the only call chrome and has neither this store nor a
  // toast surface, so everything only this frame knows — the failure it owns and
  // the waiting decision — has to be reported to it.
  useEffect(() => {
    if (!callId) return;
    void liveVoiceApi.reportWidgetOwnerState({ callId, errorCode: issue?.code ?? null, decisionWaiting })
      .catch(() => undefined);
  }, [callId, decisionWaiting, issue?.code]);

  const runAction = useCallback((action: () => Promise<void>, pending?: "mute" | "playback") => {
    setActionFailure(null);
    const startedFor = controller.getSnapshot().call?.callId;
    void action().catch(() => {
      if (controller.getSnapshot().call?.callId === startedFor) {
        setActionFailure({
          callId: startedFor,
          code: pending === "playback" ? "LIVE_PLAYBACK_FAILED" : "LIVE_CALL_ACTION_FAILED",
        });
      }
    });
  }, [controller]);

  // The widget window owns the buttons; every press arrives here as an action.
  useEffect(() => liveVoiceApi.onWidgetAction(({ action }: { action: LiveVoiceWidgetAction }) => {
    const current = snapshotRef.current;
    switch (action) {
      case "cancel":
        runAction(() => (current.starting ? controller.cancelStart() : controller.end()));
        break;
      case "mute":
        runAction(() => controller.toggleMute(), "mute");
        break;
      case "resume":
        // IPC cannot transfer transient user activation from the widget
        // renderer. Main focuses this window for the widget press; the user
        // must click the owner-frame control below so AudioContext/media play
        // runs in a real gesture handler.
        setDetailsOpen(true);
        break;
      case "end":
        runAction(() => controller.end());
        break;
      case "details":
        setDetailsOpen(true);
        break;
      case "settings":
        onOpenSettings();
        break;
    }
  }), [controller, onOpenSettings, runAction]);

  return (
    <>
      {/* Details has no trigger in this window any more — the widget's button
          opens it — so it hangs from a fixed point the shell can still show,
          just above the composer. */}
      <div ref={anchorRef} className="live-voice-details-anchor" aria-hidden="true" />
      {snapshot.call ? (
        <LiveVoiceDetails
          key={snapshot.call.callId}
          t={t}
          call={snapshot.call}
          status={snapshot.status}
          transcripts={snapshot.transcripts}
          open={detailsOpen}
          onClose={() => setDetailsOpen(false)}
          onResumePlayback={() => runAction(() => controller.resumePlayback(), "playback")}
          anchorRef={anchorRef}
          activeSessionId={useAppStore.getState().activeSessionId ?? null}
          viewingLabel={(() => { const session = useAppStore.getState().sessions.find((item) => item.id === useAppStore.getState().activeSessionId); return session ? formatWorkSessionLabel(session.projectPath, session.title, t("liveVoice.untitledWorkSession")) : null; })()}
          selectSession={(sessionId) => useAppStore.getState().selectSession(sessionId)}
          createSession={(input) => useAppStore.getState().newSession(input)}
          planCheckpoints={useAppStore.getState().planCheckpoints}
          ask={headAsk(useAppStore.getState().pendingAsks, snapshot.call?.workBinding?.workSessionId)}
          permission={headPermission(useAppStore.getState().pendingPermissions, snapshot.call?.workBinding?.workSessionId)}
          frame={({ open: menuOpen, onClose, anchorRef: menuAnchor, label, children }) => (
            <AnchoredMenu open={menuOpen} onClose={onClose} anchorRef={menuAnchor} trigger={() => null} role="dialog" label={label} side="top" align="end" menuClassName="live-voice-popup live-voice-details-popup">
              <Panel className="live-voice-details">{children}</Panel>
            </AnchoredMenu>
          )}
          resumeButton={(onClick, label) => <Button size="sm" variant="secondary" onClick={onClick}>{label}</Button>}
          closeButton={<TooltipButton type="button" className="icon-btn icon-btn-square" tooltip={t("common.close")} onClick={() => setDetailsOpen(false)}><IconClose size={15} aria-hidden="true" /></TooltipButton>}
          viewSessionButton={(onClick) => <TooltipButton type="button" className="icon-btn icon-btn-square" tooltip={t("liveVoice.viewWorkSession")} onClick={onClick}><IconExternal size={15} aria-hidden="true" /></TooltipButton>}
          decisionOpen={<Button size="sm" variant="secondary">{t("liveVoice.decisionOpen")}</Button>}
          button={({ disabled, onClick, label }) => <Button size="sm" variant="secondary" disabled={disabled} onClick={onClick}>{label}</Button>}
        />
      ) : null}
    </>
  );
}
