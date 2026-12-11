import type {
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@loom/shared";
import { Button, TooltipButton, cx } from "../ui";
import {
  ProjectRunBadge,
  ProjectRunCount,
  ProjectRunRail,
} from "../ProjectRunIndicator";
import { WorktreeBadge } from "../../features/worktree/WorktreeSidebarParts";
import {
  projectRunSummaryIsLive,
  summarizeProjectRuns,
  type SidebarRunningAffordances,
} from "../../lib/sidebar-project-runs";
import { getVisibleProjectSessions, groupProjectWorkers } from "../../lib/sidebar-project-sessions";
import { formatSessionLastReplyDate } from "../../lib/sidebar-session-date";
import {
  normalizeProjectPath,
  sessionArchived,
  sessionPinned,
} from "../../lib/sidebar-session-groups";
import {
  sidebarSessionStatus,
  type SidebarSessionOutcome,
  type SidebarSessionStatus,
} from "../../lib/sidebar-session-status";
import type { ProjectMeta, SessionMeta } from "../../lib/sidebar-preferences";
import {
  IconCheck,
  IconChevronDown,
  IconCircleAlert,
  IconFolder,
  IconMore,
  IconNewSession,
  IconPin,
  IconStar,
} from "../icons";
import {
  projectDomId,
  projectMetaFor,
  projectName,
  type ProjectEntry,
} from "./types";

export type SidebarSessionRowsProps = {
  items: SessionSummary[];
  options?: {
    temporary?: boolean;
    projectPath?: string;
    global?: boolean;
    showLastReplyDate?: boolean;
    workers?: ReadonlyMap<string, SessionSummary[]>;
  };
  page: string;
  selectedSessionId: string | null | undefined;
  sessionMenu: string | null;
  sessionMeta: Record<string, SessionMeta>;
  projectMeta: Record<string, ProjectMeta>;
  projectEntriesByPath: Map<string, ProjectEntry>;
  runningSessions: Record<string, boolean>;
  sessionOutcomes: Record<string, SidebarSessionOutcome>;
  pendingPermissions: Record<string, readonly unknown[]>;
  draggingSessionId: string | null;
  selectedIds: Set<string>;
  sessionHoverCardId: string | null;
  taskTitle: (title?: string | null) => string;
  beginSessionDrag: (event: ReactDragEvent<HTMLDivElement>, sessionId: string) => void;
  endSessionDrag: () => void;
  handleMultiSelectClick: (event: ReactMouseEvent, sessionId: string) => boolean;
  addSelectedSession: (sessionId: string) => void;
  scheduleSessionPrefetch: (sessionId: string) => void;
  cancelSessionPrefetch: () => void;
  prefetchSession: (sessionId: string) => Promise<void>;
  showSessionHoverCard: (
    session: SessionSummary,
    target: HTMLElement,
    temporary: boolean,
  ) => void;
  hideSessionHoverCard: () => void;
  scheduleSessionHoverCardHide: () => void;
  selectTemporarySession: (sessionId: string) => Promise<void>;
  selectProjectSession: (session: SessionSummary) => Promise<boolean>;
  placeMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  placeMenuAtPoint: (x: number, y: number) => void;
  openSessionRowMenu: (sessionId: string, trigger: HTMLButtonElement | null) => void;
  closeMenus: (restoreFocus?: boolean) => void;
};

function SessionStatusIndicator({ status }: { status: SidebarSessionStatus }) {
  const { t } = useTranslation();
  const labelKey =
    status === "running"
      ? "nav.sessionRunning"
      : status === "selected"
        ? "nav.sessionSelected"
        : status === "completed"
          ? "nav.sessionCompleted"
          : status === "failed"
            ? "nav.sessionFailed"
            : "nav.sessionPermission";
  const fallback =
    status === "running"
      ? "In progress"
      : status === "selected"
        ? "Selected"
        : status === "completed"
          ? "Completed"
          : status === "failed"
            ? "Failed"
            : "Permission required";
  const label = t(labelKey, { defaultValue: fallback });
  return (
    <span className={`thread-item-status ${status}`} aria-label={label} title={label}>
      {status === "completed" ? <IconCheck size={10} aria-hidden /> : null}
      {status === "failed" ? <IconCircleAlert size={11} aria-hidden /> : null}
    </span>
  );
}

export function SidebarSessionRows({
  items,
  options,
  page,
  selectedSessionId,
  sessionMenu,
  sessionMeta,
  projectMeta,
  projectEntriesByPath,
  runningSessions,
  sessionOutcomes,
  pendingPermissions,
  draggingSessionId,
  selectedIds,
  sessionHoverCardId,
  taskTitle,
  beginSessionDrag,
  endSessionDrag,
  handleMultiSelectClick,
  addSelectedSession,
  scheduleSessionPrefetch,
  cancelSessionPrefetch,
  prefetchSession,
  showSessionHoverCard,
  hideSessionHoverCard,
  scheduleSessionHoverCardHide,
  selectTemporarySession,
  selectProjectSession,
  placeMenu,
  placeMenuAtPoint,
  openSessionRowMenu,
  closeMenus,
}: SidebarSessionRowsProps) {
  const { t, i18n } = useTranslation();

  const [workerExpansion, setWorkerExpansion] = useState<Record<string, boolean>>({});
  const rows = items.flatMap((session) => {
    const workers = options?.workers?.get(session.id) ?? [];
    const expanded = workerExpansion[session.id] ?? workers.some((worker) => worker.id === selectedSessionId);
    return [
      { session, workers, expanded, nested: false },
      ...(expanded ? workers.map((worker) => ({ session: worker, workers: [], expanded: false, nested: true })) : []),
    ];
  });

  return (
    <>
      {rows.map(({ session, workers, expanded, nested }) => {
        const meta = sessionMeta[session.id] ?? {};
        const normalizedProjectPath = normalizeProjectPath(session.projectPath);
        const temporary = options?.temporary ?? !normalizedProjectPath;
        const owningProject =
          options?.global && normalizedProjectPath
            ? projectEntriesByPath.get(normalizedProjectPath)?.name ??
              projectName(
                normalizedProjectPath,
                projectMetaFor(normalizedProjectPath, projectMeta).name,
              )
            : t("nav.hoverCardTemporarySpace");
        const active = page === "chat" && selectedSessionId === session.id;
        const archived = sessionArchived(session, meta);
        const running = Boolean(runningSessions[session.id]);
        const hasPendingPermission = (pendingPermissions[session.id]?.length ?? 0) > 0;
        const status = sidebarSessionStatus({
          running,
          selected: active,
          outcome: sessionOutcomes[session.id],
          hasPendingPermission,
        });
        const lastReplyDate = options?.showLastReplyDate
          ? formatSessionLastReplyDate(
              session.updatedAt,
              new Date(),
              i18n.resolvedLanguage ?? i18n.language,
            )
          : "";
        return (
          <div
            key={session.id}
            className={`thread-item ${active ? "active" : ""} ${archived ? "archived" : ""} ${draggingSessionId === session.id ? "is-dragging" : ""} ${selectedIds.has(session.id) ? "selected" : ""}`}
            data-sidebar-session-row={session.id}
            data-sidebar-worker={nested || undefined}
            draggable={!running}
            onDragStart={(event) => {
              if (running) {
                event.preventDefault();
                return;
              }
              beginSessionDrag(event, session.id);
            }}
            onDragEnd={endSessionDrag}
            onClick={(event) => {
              const target = event.target as HTMLElement | null;
              if (target?.closest("button, [data-action]")) return;
              if (handleMultiSelectClick(event, session.id)) return;
              cancelSessionPrefetch();
              hideSessionHoverCard();
              void (temporary
                ? selectTemporarySession(session.id)
                : selectProjectSession(session));
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              // If right-clicking a non-selected row while multi-select is active,
              // add it to the selection instead of replacing.
              if (selectedIds.size > 0 && !selectedIds.has(session.id)) {
                addSelectedSession(session.id);
              }
              placeMenuAtPoint(event.clientX, event.clientY);
              openSessionRowMenu(
                session.id,
                event.currentTarget.querySelector<HTMLButtonElement>(
                  '[data-action="session-menu"]',
                ),
              );
            }}
          >
            {status ? <SessionStatusIndicator status={status} /> : null}
            <button
              type="button"
              className="thread-item-main"
              onPointerEnter={() => scheduleSessionPrefetch(session.id)}
              onPointerLeave={cancelSessionPrefetch}
              onFocus={() => void prefetchSession(session.id).catch(() => undefined)}
              onMouseEnter={(event) =>
                showSessionHoverCard(session, event.currentTarget, temporary)
              }
              onMouseLeave={scheduleSessionHoverCardHide}
              onFocusCapture={(event) =>
                showSessionHoverCard(session, event.currentTarget, temporary)
              }
              onBlur={scheduleSessionHoverCardHide}
              onClick={(event) => {
                if (handleMultiSelectClick(event, session.id)) return;
                cancelSessionPrefetch();
                hideSessionHoverCard();
                void (temporary
                  ? selectTemporarySession(session.id)
                  : selectProjectSession(session));
              }}
              aria-current={active ? "page" : undefined}
              aria-describedby={
                sessionHoverCardId === session.id ? `session-hover-${session.id}` : undefined
              }
            >
              {sessionPinned(session, meta) ? (
                <IconPin size={11} className="thread-item-pin" aria-hidden />
              ) : null}
              {session.source === "pi-native" ? (
                <span className="thread-item-source" title={t("nav.nativePiSession")}>
                  Pi
                </span>
              ) : null}
              <WorktreeBadge worktree={session.worktree} sessionId={session.id} />
              <span className="thread-item-title">{taskTitle(session.title)}</span>
              {options?.global ? (
                <span className="thread-item-project">{owningProject}</span>
              ) : null}
            </button>
            {workers.length > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="sidebar-worker-toggle"
                aria-expanded={expanded}
                aria-label={t("nav.collaborationWorkers", { count: workers.length, title: session.title })}
                onClick={() => setWorkerExpansion((current) => ({ ...current, [session.id]: !expanded }))}
              >
                {workers.some((worker) => runningSessions[worker.id]) ? <span className="collaboration-presence-dot" aria-hidden /> : null}
                {workers.length}
                <IconChevronDown size={11} aria-hidden />
              </Button>
            ) : null}
            <div
              className={cx(
                "thread-item-meta",
                sessionMenu === session.id && "is-menu-open",
              )}
            >
              {lastReplyDate ? (
                <span className="thread-item-last-reply">{lastReplyDate}</span>
              ) : null}
              <TooltipButton
                type="button"
                className="thread-item-more"
                data-action="session-menu"
                tooltip={t("nav.sessionActions", { defaultValue: "Session actions" })}
                ariaLabel={t("nav.sessionActions", { defaultValue: "Session actions" })}
                aria-haspopup="menu"
                aria-expanded={sessionMenu === session.id}
                onClick={(event) => {
                  event.stopPropagation();
                  if (sessionMenu === session.id) {
                    closeMenus();
                    return;
                  }
                  placeMenu(event);
                  openSessionRowMenu(session.id, event.currentTarget);
                }}
              >
                <IconMore size={14} />
              </TooltipButton>
            </div>
          </div>
        );
      })}
    </>
  );
}

export type SidebarProjectGroupProps = {
  entry: ProjectEntry;
  projectCollapsed: Record<string, boolean>;
  projectMenu: string | null;
  expandedProjectSessions: Record<string, boolean>;
  pinnedSessionIds: Set<string>;
  runningAffordances: SidebarRunningAffordances;
  showLastReplyDate: boolean;
  dropProjectKey: string | null;
  draggingProjectKey: string | null;
  dropIndicator: { key: string; insertAfter: boolean } | null;
  isReorderingProject: () => boolean;
  suppressProjectTitleClickRef: RefObject<boolean>;
  sessionRowProps: Omit<SidebarSessionRowsProps, "items" | "options">;
  selectProject: (path: string) => Promise<boolean>;
  setCollapsed: (path: string, value: boolean) => void;
  expandProjectSessions: (projectKey: string) => void;
  beginProjectReorderPress: (
    event: ReactPointerEvent<HTMLButtonElement>,
    projectKey: string,
  ) => void;
  moveProjectWithKeyboard: (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    projectKey: string,
  ) => void;
  onProjectDropTargetOver: (event: ReactDragEvent<HTMLElement>, entry: ProjectEntry) => void;
  onProjectDropTargetLeave: (entry: ProjectEntry) => void;
  onProjectDropTargetDrop: (event: ReactDragEvent<HTMLElement>, entry: ProjectEntry) => void;
  placeMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  placeMenuAtPoint: (x: number, y: number) => void;
  openProjectRowMenu: (projectKey: string, trigger: HTMLButtonElement | null) => void;
  closeMenus: (restoreFocus?: boolean) => void;
  createProjectSession: (path: string) => Promise<void>;
};

export function SidebarProjectGroup({
  entry,
  projectCollapsed,
  projectMenu,
  expandedProjectSessions,
  pinnedSessionIds,
  runningAffordances,
  showLastReplyDate,
  dropProjectKey,
  draggingProjectKey,
  dropIndicator,
  isReorderingProject,
  suppressProjectTitleClickRef,
  sessionRowProps,
  selectProject,
  setCollapsed,
  expandProjectSessions,
  beginProjectReorderPress,
  moveProjectWithKeyboard,
  onProjectDropTargetOver,
  onProjectDropTargetLeave,
  onProjectDropTargetDrop,
  placeMenu,
  placeMenuAtPoint,
  openProjectRowMenu,
  closeMenus,
  createProjectSession,
}: SidebarProjectGroupProps) {
  const { t } = useTranslation();
  const collapsedProject = entry.meta.collapsed ?? projectCollapsed[entry.key] ?? false;
  const projectId = projectDomId(entry.key);
  const isMenuOpen = projectMenu === entry.key;

  // Show the initial page by default; the remaining sessions stay folded
  // behind the Load more affordance.
  const sessionsExpanded = expandedProjectSessions[entry.key] ?? false;
  const history = entry.sessions.filter((session) => !pinnedSessionIds.has(session.id));
  const { parents, workers } = groupProjectWorkers(history);
  const { visibleSessions, hiddenCount } = getVisibleProjectSessions(
    parents,
    sessionsExpanded,
  );

  // The live counts cover every session in the group, including pinned and
  // folded ones, because the header answers for the whole project.
  const runSummary = summarizeProjectRuns(
    entry.sessions,
    sessionRowProps.runningSessions,
    sessionRowProps.pendingPermissions,
  );
  const runIsLive = projectRunSummaryIsLive(runSummary);
  const showRunBadge = runningAffordances.badge && runIsLive;
  const showRunRail = runningAffordances.rail && runIsLive;

  const renderProjectSessions = (sessions: SessionSummary[]) => (
    <>
      <SidebarSessionRows
        {...sessionRowProps}
        items={sessions}
        options={{
          projectPath: entry.path,
          showLastReplyDate,
          workers,
        }}
      />
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="sidebar-load-more"
          onClick={() => expandProjectSessions(entry.key)}
        >
          {t("nav.loadMoreCount", { count: hiddenCount })}
        </button>
      ) : null}
    </>
  );

  return (
    <section
      className={`sidebar-session-group project-group ${entry.meta.archived ? "archived" : ""} ${runIsLive ? "has-running-sessions" : ""} ${showRunRail ? "has-run-rail" : ""} ${collapsedProject ? "is-collapsed" : ""} ${dropProjectKey === entry.key ? "is-drop-target" : ""} ${draggingProjectKey === entry.key ? "is-dragging" : ""} ${dropIndicator?.key === entry.key ? (dropIndicator.insertAfter ? "is-drop-after" : "is-drop-before") : ""}`}
      aria-labelledby={projectId}
      data-sidebar-project-group={entry.key}
      data-current-workspace={entry.active ? "true" : undefined}
      onDragOver={(event) => {
        onProjectDropTargetOver(event, entry);
      }}
      onDragLeave={(event) => {
        const relatedTarget = event.relatedTarget;
        if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) {
          return;
        }
        onProjectDropTargetLeave(entry);
      }}
      onDrop={(event) => {
        onProjectDropTargetDrop(event, entry);
      }}
    >
      {showRunRail ? <ProjectRunRail summary={runSummary} /> : null}
      <div
        className="sidebar-session-group-header"
        onClick={(event) => {
          // Same one-target rule as a session row: the header's own controls
          // stay the only spelled-out targets, so the gutter next to a hidden
          // control still activates and toggles the group.
          const target = event.target as HTMLElement | null;
          if (target?.closest("button, [data-action]")) return;
          void (async () => {
            if (!entry.active && !(await selectProject(entry.path))) return;
            setCollapsed(entry.path, !collapsedProject);
          })();
        }}
        onContextMenu={(event) => {
          if (isReorderingProject()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          placeMenuAtPoint(event.clientX, event.clientY);
          openProjectRowMenu(
            entry.key,
            event.currentTarget.querySelector<HTMLButtonElement>(".project-more"),
          );
        }}
      >
        <TooltipButton
          type="button"
          id={projectId}
          className="sidebar-session-group-title project-toggle"
          tooltip={entry.displayPath ?? entry.path}
          tooltipDelayMs={500}
          tooltipClassName="ui-tooltip-path"
          ariaLabel={entry.name}
          aria-describedby={`${projectId}-path-description`}
          aria-expanded={!collapsedProject}
          aria-controls={`${projectId}-sessions`}
          aria-keyshortcuts="ArrowUp ArrowDown"
          aria-grabbed={draggingProjectKey === entry.key}
          data-action="toggle-project-collapse"
          onDragStart={(event) => event.preventDefault()}
          onPointerDown={(event) => beginProjectReorderPress(event, entry.key)}
          onKeyDown={(event) => moveProjectWithKeyboard(event, entry.key)}
          onClick={() => {
            if (suppressProjectTitleClickRef.current) {
              suppressProjectTitleClickRef.current = false;
              return;
            }
            void (async () => {
              if (!entry.active && !(await selectProject(entry.path))) return;
              setCollapsed(entry.path, !collapsedProject);
            })();
          }}
        >
          <IconChevronDown
            size={13}
            className={`sidebar-disclosure-icon ${collapsedProject ? "collapsed" : ""}`}
          />
          {entry.meta.pinned ? (
            <IconStar
              size={13}
              fill="currentColor"
              className="sidebar-project-pin"
              aria-hidden
            />
          ) : (
            <IconFolder size={13} aria-hidden />
          )}
          <span>{entry.name}</span>
          {showRunBadge ? <ProjectRunBadge summary={runSummary} /> : null}
          {showRunRail ? <ProjectRunCount summary={runSummary} /> : null}
          {entry.active ? (
            <span
              className="sidebar-project-active-dot"
              aria-label={t("project.active", { defaultValue: "Active" })}
            />
          ) : null}
        </TooltipButton>
        <span id={`${projectId}-path-description`} className="sr-only">
          {entry.displayPath ?? entry.path}
          {". "}
          {t("project.reorder", { name: entry.name, defaultValue: "Reorder {{name}}" })}
        </span>
        <div className="sidebar-menu-wrap">
          <TooltipButton
            type="button"
            className="thread-item-more project-more"
            tooltip={t("project.openActions", { name: entry.name })}
            ariaLabel={t("project.openActions", { name: entry.name })}
            aria-haspopup="menu"
            aria-expanded={isMenuOpen}
            onClick={(event) => {
              event.stopPropagation();
              if (isMenuOpen) {
                closeMenus();
                return;
              }
              placeMenu(event);
              openProjectRowMenu(entry.key, event.currentTarget);
            }}
          >
            <IconMore size={14} />
          </TooltipButton>
        </div>
        <TooltipButton
          type="button"
          className="sidebar-session-group-add"
          tooltip={
            entry.active
              ? t("project.newTask")
              : t("project.openAndNewTask", { defaultValue: "Open project and create task" })
          }
          ariaLabel={
            entry.active
              ? t("project.newTask")
              : t("project.openAndNewTask", { defaultValue: "Open project and create task" })
          }
          onClick={() => void createProjectSession(entry.path)}
        >
          <IconNewSession size={13} />
        </TooltipButton>
      </div>
      <div
        id={`${projectId}-sessions`}
        className={`sidebar-session-group-body project ${collapsedProject ? "collapsed" : ""}`}
        role="region"
        aria-hidden={collapsedProject}
        inert={collapsedProject ? true : undefined}
      >
        <div className="sidebar-session-group-clip">
          <div className="sidebar-session-group-list">
            {entry.sessions.length > 0 ? renderProjectSessions(visibleSessions) : (
              <div className="sidebar-session-empty">{t("nav.noProjectSessions")}</div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
