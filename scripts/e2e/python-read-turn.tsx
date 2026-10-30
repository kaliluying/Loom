import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { api } from "../../apps/desktop/src/lib/api";
import { ChatTranscript } from "../../apps/desktop/src/components/ChatTranscript";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const project = new URLSearchParams(location.search).get("project")!;
await i18n.init({
  lng: "en", resources: { en: { translation: en } }, initImmediate: false,
  interpolation: { escapeValue: false },
});
const initialId = localStorage.getItem("read-turn-session");

function ReadTurn() {
  const [sessionId, setSessionId] = useState<string | null>(initialId);
  const [content, setContent] = useState("");
  const [outcome, setOutcome] = useState("Ready");
  const [error, setError] = useState("");
  const state = useAppStore();

  const restore = async (id: string) => {
    const detail = await api.getSession(id);
    const status = await api.getStatus(id);
    const pending = await api.pendingInteractive(id);
    useAppStore.setState({
      sessions: [detail.session], activeSessionId: id,
      messages: detail.session.messages,
      runningSessions: { [id]: status.isRunning },
      agentStatuses: { [id]: status },
      pendingPermissions: { [id]: pending.permissions },
    });
    const snapshot = (detail as unknown as { snapshot: {
      turns: Array<{ status: string }>;
      tasks: Array<{ status: string; parentToolCallId: string }>;
    } }).snapshot;
    const last = snapshot.turns.at(-1);
    const lastUser = detail.session.messages.findLastIndex((item) => item.role === "user");
    const tools = detail.session.messages.slice(lastUser + 1).filter((item) => item.role === "tool");
    const denied = tools.some((item) => item.toolStatus === "denied");
    const cancelledTaskCalls = new Set(snapshot.tasks
      .filter((task) => task.status === "cancelled")
      .map((task) => task.parentToolCallId));
    const failed = tools.some((item) => item.isError && item.toolStatus !== "denied" &&
      !cancelledTaskCalls.has(item.parentToolCallId ?? ""));
    setOutcome(last?.status === "completed" && denied ? "denied"
      : last?.status === "error" || (last?.status === "completed" && failed) ? "failed" : last?.status ?? "Ready");
  };
  useEffect(() => {
    const off = api.onAgentEvent((event) => {
      useAppStore.getState().handleAgentEvent(event);
      if (event.event.type === "agent_end") void restore(event.sessionId).catch((e) => setError(String(e)));
    });
    if (sessionId) void restore(sessionId).catch((e) => setError(String(e)));
    return off;
  }, [sessionId]);

  const newSession = async () => {
    try {
      const { session } = await api.createSession({ projectPath: project, title: "Python Read Turn" });
      localStorage.setItem("read-turn-session", session.id);
      setSessionId(session.id);
      await restore(session.id);
      setError("");
    } catch (e) { setError(String(e)); }
  };
  const send = async () => {
    if (!sessionId) return;
    try {
      setError("");
      setOutcome("running");
      await api.prompt({ sessionId, content });
      setContent("");
    } catch (e) { setError(String(e)); }
  };
  const messages = state.messages;
  const pending = sessionId ? state.pendingPermissions[sessionId]?.[0] : undefined;
  return <main className="fixture">
    <header><strong>Python Read Turn · isolated development profile</strong>
      <button id="new-session" onClick={() => void newSession()}>New session</button>
      <button id="reload" onClick={() => location.reload()}>Reload</button>
    </header>
    <output id="outcome" data-session={sessionId ?? ""}>{outcome}</output>
    {error && <p role="alert">{error}</p>}
    <ChatTranscript sessionId={sessionId ?? undefined} messages={messages}
      isRunning={sessionId ? Boolean(state.runningSessions[sessionId]) : false}
      pendingPermission={pending} />
    <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <label htmlFor="prompt">Message</label>
      <textarea id="prompt" value={content} onChange={(event) => setContent(event.target.value)} />
      <button id="send" type="submit" disabled={!sessionId}>Send</button>
      <button id="stop" type="button" disabled={!sessionId}
        onClick={() => sessionId && void api.abort(sessionId).catch((e) => setError(String(e)))}>Stop</button>
    </form>
  </main>;
}

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}><ReadTurn /></I18nextProvider>,
);

// Assertions read the same store the production transcript consumes.
Object.assign(window, {
  readTurnProbe: () => {
    const state = useAppStore.getState();
    const id = state.activeSessionId;
    return {
      id,
      messages: state.messages,
      permissions: id ? state.pendingPermissions[id] ?? [] : [],
      running: id ? Boolean(state.runningSessions[id]) : false,
    };
  },
});
