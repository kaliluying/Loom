import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary, UiMessage } from "@loom/shared";
import { api } from "../../../lib/api";
import { delegationIdForMessage } from "../../../lib/subagent-panel";
import { subagentOutcome } from "../../../lib/subagent-topology";
import { delegateAgentName } from "../transcript/model";
import { getToolAction, isDelegationStartTool } from "../../../lib/tool-display";
import { useAppStore } from "../../../stores/app-store";
import { IconBot, IconCircleAlert } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { observeSessionCollaboration } from "../../sessions/session-collaboration-reader";

export function CollaborationPresenceBar({
  sessionId,
  messages,
  visible,
}: {
  sessionId: string;
  messages: readonly UiMessage[];
  visible: boolean;
}) {
  const { t } = useTranslation();
  const openSubagentTab = useAppStore((state) => state.openSubagentTab);
  const selectSession = useAppStore((state) => state.selectSession);
  const sessions = useAppStore((state) => state.sessions);
  const runningSessions = useAppStore((state) => state.runningSessions);
  const [summary, setSummary] = useState<SessionCollaborationSummary>();
  const [readReports, setReadReports] = useState<ReadonlySet<string>>(() => new Set());
  const delegates = useMemo(() => messages.filter((message) =>
    isDelegationStartTool(message.toolName) && getToolAction(message.toolName) === "delegate"
  ), [messages]);

  useEffect(() => {
    setSummary(undefined);
    return observeSessionCollaboration({
      sessionId,
      read: api.getSessionCollaboration,
      onSummary: setSummary,
      onUnavailable: () => setSummary(undefined),
      isVisible: () => visible && !document.hidden,
    });
  }, [sessionId, visible]);

  const childSessions = summary?.createdSessions ?? [];
  const exchanges = summary?.recentExchanges ?? [];
  const peers = [...new Map(exchanges.map((exchange) => [exchange.peer.sessionId, exchange.peer])).values()];
  const unread = delegates.filter((message) =>
    subagentOutcome(message) !== "running" && !readReports.has(delegationIdForMessage(message))
  );
  const unreadExchanges = exchanges.filter((exchange) =>
    exchange.direction === "incoming" && exchange.status !== "queued" &&
    exchange.status !== "running" && !readReports.has(exchange.messageId)
  );
  const unreadCount = unread.length + unreadExchanges.length;
  if (delegates.length === 0 && childSessions.length === 0 && peers.length === 0) return null;

  return (
    <section className="collaboration-presence" aria-label={t("chat.collaborationPresence")}>
      {delegates.map((message) => {
        const id = delegationIdForMessage(message);
        const name = message.agentName || delegateAgentName(message) || t("chat.subagent");
        const status = subagentOutcome(message);
        return (
          <Button
            variant="ghost"
            size="sm"
            className="collaboration-presence-chip"
            key={id}
            type="button"
            data-status={status}
            aria-label={t("chat.openWorkerReport", { name })}
            onClick={() => {
              if (status !== "running") {
                setReadReports((current) => new Set(current).add(id));
              }
              openSubagentTab(id, name);
            }}
          >
            <IconBot size={13} aria-hidden />
            <span>{name}</span>
            <span className="collaboration-presence-status">{t(`chat.workerStatus.${status}`)}</span>
          </Button>
        );
      })}
      {peers.map((peer) => (
        <Button
          variant="ghost"
          size="sm"
          className="collaboration-presence-chip"
          key={peer.sessionId}
          type="button"
          disabled={peer.available === false}
          onClick={() => {
            setReadReports((current) => new Set([
              ...current,
              ...exchanges
                .filter((item) => item.peer.sessionId === peer.sessionId && item.status !== "queued" && item.status !== "running")
                .map((item) => item.messageId),
            ]));
            void selectSession(peer.sessionId);
          }}
        >
          <IconBot size={13} aria-hidden />
          <span>{peer.title}</span>
        </Button>
      ))}
      {childSessions.map((child) => (
        <Button
          variant="ghost"
          size="sm"
          className="collaboration-presence-chip"
          key={child.sessionId}
          type="button"
          disabled={child.available === false}
          onClick={() => void selectSession(child.sessionId)}
        >
          {runningSessions[child.sessionId]
            ? <span className="collaboration-presence-dot is-running" aria-hidden />
            : <IconBot size={13} aria-hidden />}
          <span>{child.title}</span>
          {sessions.find((session) => session.id === child.sessionId)?.modelId ? (
            <span className="collaboration-presence-status">
              {sessions.find((session) => session.id === child.sessionId)?.modelId}
              {sessions.find((session) => session.id === child.sessionId)?.thinkingLevel && sessions.find((session) => session.id === child.sessionId)?.thinkingLevel !== "off"
                ? ` · ${sessions.find((session) => session.id === child.sessionId)?.thinkingLevel}`
                : ""}
            </span>
          ) : null}
        </Button>
      ))}
      {unreadCount > 0 ? (
        <span className="collaboration-presence-unread" role="status">
          <IconCircleAlert size={13} aria-hidden />
          {t("chat.unreadWorkerReports", { count: unreadCount })}
        </span>
      ) : null}
    </section>
  );
}
