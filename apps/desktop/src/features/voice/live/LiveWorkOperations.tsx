import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import type { LiveWorkOperationView } from "@pi-desktop/shared";
import { liveVoiceApi } from "./live-voice-api";

export function LiveWorkOperations({
  callId,
  currentSessionId,
  operations,
  t,
  busyOperationId,
  setBusyOperationId,
  setMessage,
  onOpenSelection,
  onCreateSession,
  button,
}: {
  callId: string;
  currentSessionId?: string;
  operations: LiveWorkOperationView[];
  t: TFunction;
  busyOperationId: string | null;
  setBusyOperationId: (operationId: string | null) => void;
  setMessage: (message: string | null) => void;
  onOpenSelection: (callId: string, selectionRef: string) => Promise<void>;
  onCreateSession: (callId: string, selectionRef: string) => Promise<void>;
  button: (input: { disabled: boolean; onClick: () => void; label: string }) => ReactNode;
}) {
  return (
    <div className="live-voice-work-operations" aria-live="polite" aria-relevant="additions text">
      {operations.map((operation) => {
        const statusKey = operation.execution !== "not-started" ? operation.execution : operation.admission;
        const status = t(`liveVoice.workStatus.${statusKey}`);
        return (
          <div className="live-voice-work-operation" key={operation.operationId}>
            <div className="live-voice-work-operation-content">
              <span>{status}</span>
              {operation.workSessionLabel && operation.workSessionId !== currentSessionId ? (
                <span className="live-voice-work-result-state">{t("liveVoice.boundWorkSession", { label: operation.workSessionLabel })}</span>
              ) : null}
              {operation.summary ? <span className="live-voice-work-summary">{operation.summary}</span> : null}
              {operation.failureCode ? <span className="live-voice-work-result-state">{t(`liveVoice.workFailure.${operation.failureCode}`)}</span> : null}
              {operation.resultSummary ? <span className="live-voice-work-summary">{operation.resultSummary}</span> : null}
              {operation.resultState === "pending" || operation.resultState === "unavailable" ? (
                <span className="live-voice-work-result-state">{t(`liveVoice.resultStatus.${operation.resultState}`)}</span>
              ) : null}
              {operation.feedbackStatus ? (
                <span className="live-voice-work-feedback-status">{t(`liveVoice.feedbackStatus.${operation.feedbackStatus}`)}</span>
              ) : null}
            </div>
            {operation.selections?.length ? (
              <div className="live-voice-work-selections">
                {operation.selections.map((selection) => (
                  <div className="live-voice-work-selection" key={selection.selectionRef}>
                    <span>{selection.label || t("liveVoice.untitledWorkSession")}{selection.duplicateLabel ? ` · ${t("liveVoice.duplicateSessionLabel")}` : ""}</span>
                    {selection.action === "open" ? (
                      {button({ disabled: busyOperationId === operation.operationId, onClick: () => void (async () => {
                          setBusyOperationId(operation.operationId);
                          setMessage(null);
                          try {
                            await onOpenSelection(callId, selection.selectionRef);
                          } catch {
                            setMessage(t("liveVoice.sessionOpenFailed"));
                          } finally {
                            setBusyOperationId(null);
                          }
                        })()}
                      >
                        {t("liveVoice.openSelectedSession"), label: t("liveVoice.openSelectedSession") })}
                    ) : null}
                    {selection.action === "create" ? (
                      {button({ disabled: busyOperationId === operation.operationId, onClick: () => void (async () => {
                          setBusyOperationId(operation.operationId);
                          setMessage(null);
                          try {
                            await onCreateSession(callId, selection.selectionRef);
                          } catch {
                            setMessage(t("liveVoice.sessionCreateFailed"));
                          } finally {
                            setBusyOperationId(null);
                          }
                        })()}
                      >
                        {t("liveVoice.createInProject", { label: selection.label || t("liveVoice.unknownProject") }), label: t("liveVoice.createInProject", { label: selection.label || t("liveVoice.unknownProject") }) })}
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {operation.workSessionId && operation.turnId && ["running", "waiting-permission", "waiting-input"].includes(operation.execution) ? (
              {button({ disabled: busyOperationId === operation.operationId, onClick: () => void (async () => {
                  setBusyOperationId(operation.operationId);
                  setMessage(null);
                  try {
                    const result = await liveVoiceApi.stopWorkOperation({ callId, operationId: operation.operationId });
                    setMessage(result.status === "requested"
                      ? t("liveVoice.stopRequested")
                      : result.status === "already-terminal" || result.status === "stale-target"
                        ? t("liveVoice.staleStop")
                        : t("liveVoice.workActionFailed"));
                  } catch {
                    setMessage(t("liveVoice.workActionFailed"));
                  } finally {
                    setBusyOperationId(null);
                  }
                })()}
              >
                {t("liveVoice.stopWork"), label: t("liveVoice.stopWork") })}
            ) : null}
            {operation.execution === "queued" && operation.queueEntryId && operation.workSessionId ? (
              {button({ disabled: busyOperationId === operation.operationId, onClick: () => void (async () => {
                  setBusyOperationId(operation.operationId);
                  setMessage(null);
                  try {
                    const result = await liveVoiceApi.cancelQueuedWorkOperation({ callId, operationId: operation.operationId });
                    setMessage(result.status === "canceled"
                      ? t("liveVoice.queueCanceled")
                      : result.status === "already-delivered" || result.status === "not-found" || result.status === "stale-target"
                        ? t("liveVoice.queueCancelStale")
                        : t("liveVoice.workActionFailed"));
                  } catch {
                    setMessage(t("liveVoice.queueCancelStale"));
                  } finally {
                    setBusyOperationId(null);
                  }
                })()}
              >
                {t("liveVoice.cancelQueued"), label: t("liveVoice.cancelQueued") })}
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
