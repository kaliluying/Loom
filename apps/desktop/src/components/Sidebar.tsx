import { IconClock } from "./icons";
import { sessionAllows } from "../lib/session-capabilities";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type AnimationEventHandler as ReactAnimationEventHandler,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { TooltipButton, cx } from "./ui";

import {
  placeSidebarFloatingMenuTop,
  SIDEBAR_FLOATING_MENU_MAX_HEIGHT,
  SIDEBAR_MENU_VIEWPORT_PADDING,
} from "../lib/sidebar-floating-menu";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { SessionHoverCard } from "../features/sessions/SessionHoverCard";
import { useSessionHoverCard } from "../features/sessions/useSessionHoverCard";
import { isDefaultSessionTitle, useAppStore } from "../stores/app-store";
import {
  getGlobalPinnedSessions,
  normalizeProjectPath,
  sessionArchived,
  sessionPinned,
} from "../lib/sidebar-session-groups";
import { groupedProjectWorkerIds, updateProjectSessionExpansion } from "../lib/sidebar-project-sessions";
import { listableSessions } from "../lib/session-origin";
import {
  composerDropItems,
  hasComposerFileDrag,
} from "../lib/composer-drop";
import {
  projectGroupKeyFromPoint,
  projectReorderInsertAfter,
  projectReorderShouldArm,
  sameProjectReorderBucket,
} from "../lib/sidebar-project-reorder";
import { resolveSidebarRunningAffordances } from "../lib/sidebar-project-runs";
import { formatSessionLink } from "@loom/shared";
import type { SessionSummary } from "@loom/shared";
import type {
  ProjectSort,
  SessionSort,
} from "../lib/sidebar-preferences";
import {
  clampSidebarWidth,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
} from "../lib/sidebar-preferences";
import {
  SIDEBAR_RESIZE_STEP,
  sidebarPointerResize,
  sidebarResetWidth,
} from "../lib/sidebar-resize";
import { BrandLogo } from "./BrandLogo";
import { WorktreeDialogs } from "../features/worktree/WorktreeSidebarParts";
import { WorktreeBehindWatcher } from "../features/worktree/WorktreeBehind";
import { useArmedDelete } from "../hooks/use-armed-delete";
import { ProjectDeleteDialog } from "./ProjectDeleteDialog";
import { ProjectEditDialog } from "./ProjectEditDialog";
import { SessionRenameDialog } from "./SessionRenameDialog";
import { SidebarFloatingMenus } from "./sidebar/SidebarFloatingMenus";
import {
  SidebarProjectGroup,
  SidebarSessionRows,
} from "./sidebar/SidebarSessionRows";
import {
  projectMetaFor,
  projectName,
  SESSION_DRAG_MIME,
  type ProjectEntry,
  type SidebarMenuPosition,
} from "./sidebar/types";
import {
  IconArrowUpDown,
  IconPlug,
  IconNewSession,
  IconFolder,
  IconNewProject,
  IconSidebar,
  IconSettings,
} from "./icons";

type SidebarResizeState = {
  pointerId: number;
  startX: number;
  startWidth: number;
  currentWidth: number;
  frame: number;
  handle: HTMLDivElement;
};

type ProjectReorderPointerState = {
  pointerId: number;
  projectKey: string;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  armed: boolean;
  dropKey: string | null;
  dropTop: number;
  dropHeight: number;
  insertAfter: boolean;
  onMove: (event: PointerEvent) => void;
  onUp: (event: PointerEvent) => void;
  onCancel: (event: PointerEvent) => void;
};

function clearSidebarResizeStyles(): void {
  document.documentElement.removeAttribute("data-sidebar-resizing");
}

function timestamp(value?: string) {
  const parsed = value ? Date.parse(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function optionalTimestamp(value?: string): number | null {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function firstSessionDate(
  sessions: SessionSummary[],
  field: "createdAt" | "updatedAt",
): number | null {
  const values = sessions
    .map((session) => timestamp(session[field]))
    .filter((value) => value > 0);
  return values.length ? Math.min(...values) : null;
}

function lastSessionDate(
  sessions: SessionSummary[],
  field: "createdAt" | "updatedAt",
): number | null {
  const values = sessions
    .map((session) => timestamp(session[field]))
    .filter((value) => value > 0);
  return values.length ? Math.max(...values) : null;
}

function compareOptionalDate(
  a: number | null,
  b: number | null,
  descending: boolean,
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return descending ? b - a : a - b;
}

export function Sidebar({
  onToggleSidebar,
  onNewTask,
  newTaskShortcut = "",
  sidebarToggleShortcut,
  sidebarWidth,
  widthMax = SIDEBAR_WIDTH_MAX,
  onWidthChange,
  onWidthCommit,
  onResizeCollapse,
  className,
  onAnimationEnd,
}: {
  onToggleSidebar: () => void;
  onNewTask?: () => void;
  newTaskShortcut?: string;
  sidebarToggleShortcut: string;
  sidebarWidth: number;
  widthMax?: number;
  onWidthChange: (width: number) => void;
  onWidthCommit: (width: number) => void;
  onResizeCollapse: () => void;
  className?: string;
  onAnimationEnd?: ReactAnimationEventHandler<HTMLElement>;
}) {
  const { t } = useTranslation();
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const selectingSessionId = useAppStore((s) => s.selectingSessionId);
  const workspace = useAppStore((s) => s.workspace);
  const openProjects = useAppStore((s) => s.openProjects);
  const openProjectPathsState = useAppStore((s) => s.openProjectPaths);
  const activeProjectPathState = useAppStore((s) => s.activeProjectPath);
  const projectMeta = useAppStore((s) => s.projectMeta);
  const projectCollapsed = useAppStore((s) => s.projectCollapsed);
  const sessionMeta = useAppStore((s) => s.sessionMeta);
  const sessionView = useAppStore((s) => s.sessionView);
  const projectSort = useAppStore((s) => s.projectSort);
  const runningSessions = useAppStore((s) => s.runningSessions);
  const sessionOutcomes = useAppStore((s) => s.sessionOutcomes);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const setPage = useAppStore((s) => s.setPage);
  const navBack = useAppStore((s) => s.navBack);
  const canNavBack = useAppStore((s) => s.canNavBack);
  const page = useAppStore((s) => s.page);
  const settings = useAppStore((s) => s.settings);
  // Project headers must answer "is anything running under here?" while the
  // group is collapsed, so both affordances are resolved once per render
  // rather than re-derived per row.
  const runningAffordances = resolveSidebarRunningAffordances(settings);
  const prefetchSession = useAppStore((s) => s.prefetchSession);
  const selectSession = useAppStore((s) => s.selectSession);
  const newSession = useAppStore((s) => s.newSession);
  const forkSessionAction = useAppStore((s) => s.forkSession);
  const openProject = useAppStore((s) => s.openProject);
  const refreshProject = useAppStore((s) => s.refreshProject);
  const clearProject = useAppStore((s) => s.clearProject);
  const activateProject = useAppStore((s) => s.activateProject);
  const renameProject = useAppStore((s) => s.renameProject);
  const toggleSessionPinned = useAppStore((s) => s.toggleSessionPinned);
  const archiveSessionAction = useAppStore((s) => s.archiveSession);
  const restoreSession = useAppStore((s) => s.restoreSession);
  const renameSession = useAppStore((s) => s.renameSession);
  const deleteSessionAction = useAppStore((s) => s.deleteSession);
  const setSessionSort = useAppStore((s) => s.setSessionSort);
  const moveSessionProject = useAppStore((s) => s.moveSessionProject);
  const setSessionArchiveVisibility = useAppStore((s) => s.setSessionArchiveVisibility);
  const toggleProjectPinned = useAppStore((s) => s.toggleProjectPinned);
  const archiveProjectAction = useAppStore((s) => s.archiveProject);
  const restoreProject = useAppStore((s) => s.restoreProject);
  const setProjectCollapsed = useAppStore((s) => s.setProjectCollapsed);
  const setProjectSort = useAppStore((s) => s.setProjectSort);
  const reorderProjects = useAppStore((s) => s.reorderProjects);
  const showToast = useAppStore((s) => s.showToast);
  const version = useAppStore((s) => s.version);

  const [sortOpen, setSortOpen] = useState(false);
  const [sessionMenu, setSessionMenu] = useState<string | null>(null);
  const [renameFor, setRenameFor] = useState<SessionSummary | null>(null);
  const [editProjectFor, setEditProjectFor] = useState<ProjectEntry | null>(null);
  const [deleteProjectFor, setDeleteProjectFor] = useState<ProjectEntry | null>(null);
  // Which row menu item is armed for its second, confirming click.
  const { armed: armedDelete, setArmed: setArmedDelete } = useArmedDelete();
  const [projectMenu, setProjectMenu] = useState<string | null>(null);
  // Multi-select: Shift/Cmd+click session rows for batch operations.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const lastClickedIdRef = useRef<string | null>(null);
  const [sectionMenu, setSectionMenu] = useState<"sessions" | "projects" | null>(null);
  const [menuPosition, setMenuPosition] = useState<SidebarMenuPosition | null>(null);
  const {
    card: sessionHoverCard,
    show: revealSessionHoverCard,
    hide: hideSessionHoverCard,
    scheduleHide: scheduleSessionHoverCardHide,
    keepVisible: keepSessionHoverCardVisible,
    registerDismissGuard: registerSessionHoverCardDismissGuard,
  } = useSessionHoverCard();
  const [expandedProjectSessions, setExpandedProjectSessions] = useState<Record<string, boolean>>({});
  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(null);
  const [dropProjectKey, setDropProjectKey] = useState<string | null>(null);
  const [projectsDropActive, setProjectsDropActive] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [draggingProjectKey, setDraggingProjectKey] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ key: string; insertAfter: boolean } | null>(null);
  const [windowFocused, setWindowFocused] = useState(true);

  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const sessionPrefetchTimerRef = useRef<number | undefined>(undefined);
  const sidebarResizeRef = useRef<SidebarResizeState | null>(null);
  const projectReorderRef = useRef<ProjectReorderPointerState | null>(null);
  const suppressProjectTitleClickRef = useRef(false);
  const projectEntriesRef = useRef<ProjectEntry[]>([]);
  const reorderProjectEntriesRef = useRef<(
    sourceKey: string,
    targetKey: string,
    insertAfter: boolean,
  ) => void>(() => {});

  const finishSidebarResize = useCallback((cancelled: boolean, collapse = false) => {
    const state = sidebarResizeRef.current;
    if (!state) return;
    if (collapse) {
      // Keep the previewed width for the exit animation and persist nothing:
      // the shell restores the preferred expanded width on reopen.
    } else if (cancelled) {
      onWidthChange(state.startWidth);
    } else {
      onWidthChange(state.currentWidth);
      onWidthCommit(state.currentWidth);
    }
    sidebarResizeRef.current = null;
    if (state.frame) cancelAnimationFrame(state.frame);
    clearSidebarResizeStyles();
    if (state.handle.hasPointerCapture(state.pointerId)) {
      state.handle.releasePointerCapture(state.pointerId);
    }
    setSidebarResizing(false);
    if (collapse) onResizeCollapse();
  }, [onResizeCollapse, onWidthChange, onWidthCommit]);

  const startSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || sidebarResizeRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    // Anchor to the rendered width so pressing the handle never resizes the
    // column; the live budget only limits where the gesture may land.
    const startWidth = clampSidebarWidth(sidebarWidth);
    sidebarResizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      currentWidth: startWidth,
      frame: 0,
      handle: event.currentTarget,
    };
    setSidebarResizing(true);
    document.documentElement.setAttribute("data-sidebar-resizing", "true");
    event.currentTarget.setPointerCapture(event.pointerId);
  }, [sidebarWidth, widthMax]);

  const moveSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const state = sidebarResizeRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const result = sidebarPointerResize({
      startWidth: state.startWidth,
      deltaX: event.clientX - state.startX,
      maxWidth: widthMax,
    });
    if (result.type === "collapse") {
      finishSidebarResize(true, true);
      return;
    }
    state.currentWidth = result.width;
    if (state.frame) return;
    state.frame = requestAnimationFrame(() => {
      if (sidebarResizeRef.current !== state) return;
      state.frame = 0;
      onWidthChange(state.currentWidth);
    });
  }, [finishSidebarResize, onWidthChange, widthMax]);

  const endSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (sidebarResizeRef.current?.pointerId !== event.pointerId) return;
    finishSidebarResize(false);
  }, [finishSidebarResize]);

  const cancelSidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (sidebarResizeRef.current?.pointerId !== event.pointerId) return;
    finishSidebarResize(true);
  }, [finishSidebarResize]);

  const handleSidebarResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const currentWidth = clampSidebarWidth(sidebarWidth, widthMax);
    const nextWidth = event.key === "Home"
      ? SIDEBAR_WIDTH_MIN
      : event.key === "End"
        ? clampSidebarWidth(widthMax, widthMax)
        : clampSidebarWidth(
            currentWidth + (event.key === "ArrowRight" ? SIDEBAR_RESIZE_STEP : -SIDEBAR_RESIZE_STEP),
            widthMax,
          );
    if (nextWidth === currentWidth) return;
    onWidthCommit(nextWidth);
  }, [onWidthCommit, sidebarWidth, widthMax]);

  /**
   * Double-click reset: the shell's default width, clamped by the live
   * three-column budget. A pointer gesture that is somehow still open is
   * dropped first so its release cannot overwrite the reset.
   */
  const resetSidebarWidth = useCallback(() => {
    if (sidebarResizeRef.current) finishSidebarResize(true);
    onWidthCommit(sidebarResetWidth(widthMax));
  }, [finishSidebarResize, onWidthCommit, widthMax]);

  useEffect(() => {
    if (!sidebarResizing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      finishSidebarResize(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [finishSidebarResize, sidebarResizing]);

  useEffect(() => {
    return () => {
      const state = sidebarResizeRef.current;
      if (!state) return;
      if (state.frame) cancelAnimationFrame(state.frame);
      onWidthChange(state.startWidth);
      clearSidebarResizeStyles();
      sidebarResizeRef.current = null;
    };
  }, [onWidthChange]);

  // Mirror window focus onto the sidebar; a blurred window can keep CSS :hover
  // latched on the row under the cursor.
  useEffect(() => {
    const onWindowFocus = () => setWindowFocused(document.hasFocus());
    const onWindowBlur = () => setWindowFocused(false);
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);

  // Escape clears multi-select (only when no menu is open — menus consume
  // their own Escape first, so clearing happens on the next press).
  useEffect(() => {
    if (selectedIds.size === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Let menu/sort close handlers consume Escape first.
      if (sessionMenu || projectMenu || sectionMenu || sortOpen) return;
      setSelectedIds(new Set());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedIds.size, sessionMenu, projectMenu, sectionMenu, sortOpen]);

  const showArchived = sessionView.archived;
  const sessionSort = sessionView.sort;
  const displaySessionSort: Exclude<SessionSort, "manual"> =
    sessionSort === "manual" ? "recent" : sessionSort;
  const displayProjectSort: ProjectSort = projectSort;
  const activeProjectPath = normalizeProjectPath(activeProjectPathState ?? workspace?.path);
  const selectedSessionId = selectingSessionId ?? activeSessionId;
  const openProjectPaths = useMemo(
    () =>
      openProjectPathsState
        .map((path) => normalizeProjectPath(path))
        .filter((path): path is string => Boolean(path)),
    [openProjectPathsState],
  );

  const closeMenus = useCallback((restoreFocus = true) => {
    const trigger = menuTriggerRef.current;
    setSortOpen(false);
    setSessionMenu(null);
    setProjectMenu(null);
    setSectionMenu(null);
    setMenuPosition(null);
    if (restoreFocus && trigger) requestAnimationFrame(() => trigger.focus());
  }, []);

  const placeMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const anchor = { top: rect.top, bottom: rect.bottom };
    setMenuPosition({
      top: placeSidebarFloatingMenuTop(
        anchor,
        SIDEBAR_FLOATING_MENU_MAX_HEIGHT,
        window.innerHeight,
      ),
      left: Math.max(SIDEBAR_MENU_VIEWPORT_PADDING, rect.right + 4),
      anchorTop: anchor.top,
      anchorBottom: anchor.bottom,
    });
  }, []);

  // Body-level sidebar menus always anchor their left edge to the right side
  // of the trigger or pointer; they never flip to the left at the viewport edge.
  const placeMenuAtPoint = useCallback((x: number, y: number) => {
    const anchor = { top: y, bottom: y };
    setMenuPosition({
      top: placeSidebarFloatingMenuTop(
        anchor,
        SIDEBAR_FLOATING_MENU_MAX_HEIGHT,
        window.innerHeight,
      ),
      left: Math.max(SIDEBAR_MENU_VIEWPORT_PADDING, x + 4),
      anchorTop: anchor.top,
      anchorBottom: anchor.bottom,
    });
  }, []);

  const openSessionRowMenu = useCallback(
    (sessionId: string, trigger: HTMLButtonElement | null) => {
      menuTriggerRef.current = trigger;
      setSortOpen(false);
      setProjectMenu(null);
      setSectionMenu(null);
      hideSessionHoverCard();
      setSessionMenu(sessionId);
    },
    [hideSessionHoverCard],
  );

  const openProjectRowMenu = useCallback(
    (projectKey: string, trigger: HTMLButtonElement | null) => {
      menuTriggerRef.current = trigger;
      setSortOpen(false);
      setSessionMenu(null);
      setSectionMenu(null);
      setProjectMenu(projectKey);
    },
    [],
  );

  const openSectionMenu = useCallback(
    (section: "sessions" | "projects", x: number, y: number) => {
      menuTriggerRef.current = null;
      setSortOpen(false);
      setSessionMenu(null);
      setProjectMenu(null);
      placeMenuAtPoint(x, y);
      setSectionMenu(section);
    },
    [placeMenuAtPoint],
  );

  const buildLabel = version?.version ? `v${version.version}` : t("nav.buildUnknown");
  const taskTitle = useCallback((title?: string | null) => {
    const value = (title || "").trim();
    return isDefaultSessionTitle(value) ? t("chat.untitledTask") : value;
  }, [t]);

  const filtered = useMemo(() => {
    // A scheduled run's transcript belongs to the Scheduled page, not to the
    // project groups: that page's task column and run history are its entry
    // point (issue #1291). The session stays in the store so the chat surface
    // can still resolve its title, source, and capabilities when it is opened
    // from there.
    const candidates = listableSessions(sessions)
      .filter((session) => showArchived || !sessionArchived(session, sessionMeta[session.id]));
    // Empty sessions are durable sidebar rows now. Their message count, not
    // their title, controls New Task reuse, so a manual rename never changes
    // the empty-slot behavior.
    return candidates;
  }, [sessions, showArchived, sessionMeta]);

  const compareSessions = useCallback((a: SessionSummary, b: SessionSummary) => {
    const aMeta = sessionMeta[a.id] ?? {};
    const bMeta = sessionMeta[b.id] ?? {};
    const archiveOrder = Number(sessionArchived(a, aMeta)) - Number(sessionArchived(b, bMeta));
    if (archiveOrder !== 0) return archiveOrder;
    const pinOrder = Number(sessionPinned(b, bMeta)) - Number(sessionPinned(a, aMeta));
    if (pinOrder !== 0) return pinOrder;
    if (displaySessionSort === "name") {
      const byName = taskTitle(a.title).localeCompare(taskTitle(b.title), undefined, {
        sensitivity: "base",
      });
      if (byName !== 0) return byName;
    } else if (displaySessionSort === "oldest") {
      const byCreated = compareOptionalDate(
        optionalTimestamp(a.createdAt),
        optionalTimestamp(b.createdAt),
        false,
      );
      if (byCreated !== 0) return byCreated;
    } else if (displaySessionSort === "created") {
      const byCreated = compareOptionalDate(
        optionalTimestamp(a.createdAt),
        optionalTimestamp(b.createdAt),
        true,
      );
      if (byCreated !== 0) return byCreated;
    } else {
      const byRecent = compareOptionalDate(
        optionalTimestamp(a.updatedAt),
        optionalTimestamp(b.updatedAt),
        true,
      );
      if (byRecent !== 0) return byRecent;
    }
    return a.id.localeCompare(b.id);
  }, [displaySessionSort, sessionMeta, taskTitle]);

  const pinnedSessions = useMemo(
    () => getGlobalPinnedSessions(filtered, sessionMeta, projectMeta, showArchived)
      .sort(compareSessions),
    [filtered, sessionMeta, projectMeta, showArchived, compareSessions],
  );
  const pinnedSessionIds = useMemo(
    () => new Set(pinnedSessions.map((session) => session.id)),
    [pinnedSessions],
  );

  const projectEntries = useMemo(() => {
    const byPath = new Map<string, ProjectEntry>();
    const add = (rawPath: string, name?: string, branch?: string, open = false) => {
      const normalized = normalizeProjectPath(rawPath);
      if (!normalized) return;
      const existing = byPath.get(normalized);
      if (existing) {
        existing.open ||= open;
        if (name && existing.name === projectName(existing.path)) existing.name = name;
        if (branch && !existing.branch) existing.branch = branch;
        return;
      }
      const meta = projectMetaFor(rawPath, projectMeta);
      byPath.set(normalized, {
        path: rawPath,
        displayPath: undefined,
        key: normalized,
        name: projectName(rawPath, meta.name ?? name),
        sessions: [],
        open,
        active: normalized === activeProjectPath,
        meta,
        branch,
      });
    };
    for (const path of openProjectPaths) {
      const record = openProjects.find(
        (project) => normalizeProjectPath(project.path) === path,
      );
      add(path, record?.name, record?.branch, true);
    }
    if (workspace?.path) add(workspace.path, workspace.name, workspace.branch, true);
    for (const session of filtered) {
      const sessionPath = normalizeProjectPath(session.projectPath);
      if (!sessionPath) continue;
      // A closed project remains discoverable in Projects, but its historical
      // sessions must not recreate a sidebar tab that the user just closed.
      const entry = byPath.get(sessionPath);
      if (entry) entry.sessions.push(session);
    }
    const result = [...byPath.values()].filter(
      (entry) => showArchived || !entry.meta.archived,
    );
    for (const entry of result) entry.sessions.sort(compareSessions);
    result.sort((a, b) => {
      const archiveOrder = Number(!!a.meta.archived) - Number(!!b.meta.archived);
      if (archiveOrder !== 0) return archiveOrder;
      const pinOrder = Number(!!b.meta.pinned) - Number(!!a.meta.pinned);
      if (pinOrder !== 0) return pinOrder;
      if (displayProjectSort === "manual") {
        const byOrder =
          (a.meta.order ?? Number.MAX_SAFE_INTEGER) -
          (b.meta.order ?? Number.MAX_SAFE_INTEGER);
        if (byOrder !== 0) return byOrder;
      } else if (displayProjectSort === "name") {
        const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        if (byName !== 0) return byName;
      } else if (
        displayProjectSort === "oldest" ||
        displayProjectSort === "created"
      ) {
        const dateForProject =
          displayProjectSort === "oldest" ? firstSessionDate : lastSessionDate;
        const aCreated = dateForProject(a.sessions, "createdAt");
        const bCreated = dateForProject(b.sessions, "createdAt");
        const byCreated = compareOptionalDate(
          aCreated,
          bCreated,
          displayProjectSort === "created",
        );
        if (byCreated !== 0) return byCreated;
      } else {
        const aRecent = lastSessionDate(a.sessions, "updatedAt");
        const bRecent = lastSessionDate(b.sessions, "updatedAt");
        const byRecent = compareOptionalDate(aRecent, bRecent, true);
        if (byRecent !== 0) return byRecent;
      }
      return a.key.localeCompare(b.key);
    });
    return result;
  }, [
    filtered,
    openProjectPaths,
    openProjects,
    workspace,
    activeProjectPath,
    projectMeta,
    showArchived,
    displayProjectSort,
    sessionMeta,
    compareSessions,
  ]);

  // Look up project entries by normalized path so session rows can fetch the
  // workspace name (and any other project metadata) for the hover card.
  const projectEntriesByPath = useMemo(() => {
    const map = new Map<string, ProjectEntry>();
    for (const entry of projectEntries) map.set(entry.key, entry);
    return map;
  }, [projectEntries]);

  projectEntriesRef.current = projectEntries;

  const finishProjectReorderPress = useCallback((opts?: { keepClickSuppressed?: boolean }) => {
    const state = projectReorderRef.current;
    if (state) {
      window.removeEventListener("pointermove", state.onMove, true);
      window.removeEventListener("pointerup", state.onUp, true);
      window.removeEventListener("pointercancel", state.onCancel, true);
      projectReorderRef.current = null;
    }
    if (!opts?.keepClickSuppressed) suppressProjectTitleClickRef.current = false;
    setDraggingProjectKey(null);
    setDropIndicator(null);
    document.documentElement.removeAttribute("data-project-reordering");
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!projectReorderRef.current) return;
      event.preventDefault();
      finishProjectReorderPress();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      finishProjectReorderPress();
    };
  }, [finishProjectReorderPress]);

  const reorderProjectEntries = useCallback(
    (sourceKey: string, targetKey: string, insertAfter: boolean) => {
      if (!sourceKey || !targetKey || sourceKey === targetKey) return;
      const keys = projectEntries.map((entry) => entry.key);
      const sourceIndex = keys.indexOf(sourceKey);
      const targetIndex = keys.indexOf(targetKey);
      if (sourceIndex < 0 || targetIndex < 0) return;
      const source = projectEntries[sourceIndex];
      const target = projectEntries[targetIndex];
      if (!sameProjectReorderBucket(source.meta, target.meta)) {
        return;
      }
      keys.splice(sourceIndex, 1);
      const nextTargetIndex = keys.indexOf(targetKey) + (insertAfter ? 1 : 0);
      keys.splice(nextTargetIndex, 0, sourceKey);
      reorderProjects(keys);
    },
    [projectEntries, reorderProjects],
  );
  reorderProjectEntriesRef.current = reorderProjectEntries;

  const beginProjectReorderPress = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, projectKey: string) => {
      if (event.button !== 0 || event.pointerType === "touch" || projectReorderRef.current) {
        return;
      }

      const onMove = (moveEvent: PointerEvent) => {
        const current = projectReorderRef.current;
        if (!current || current.pointerId !== moveEvent.pointerId) return;
        current.lastX = moveEvent.clientX;
        current.lastY = moveEvent.clientY;
        if (!current.armed) {
          if (
            !projectReorderShouldArm(
              moveEvent.clientX - current.startX,
              moveEvent.clientY - current.startY,
            )
          ) {
            return;
          }
          current.armed = true;
          suppressProjectTitleClickRef.current = true;
          document.documentElement.setAttribute("data-project-reordering", "true");
          setDraggingProjectKey(current.projectKey);
        }
        moveEvent.preventDefault();
        const target = projectGroupKeyFromPoint(moveEvent.clientX, moveEvent.clientY);
        const source = projectEntriesRef.current.find((entry) => entry.key === current.projectKey);
        const destination = target
          ? projectEntriesRef.current.find((entry) => entry.key === target.key)
          : undefined;
        if (
          target &&
          source &&
          destination &&
          target.key !== current.projectKey &&
          sameProjectReorderBucket(source.meta, destination.meta)
        ) {
          const insertAfter = projectReorderInsertAfter(
            moveEvent.clientY,
            target.top,
            target.height,
          );
          current.dropKey = target.key;
          current.dropTop = target.top;
          current.dropHeight = target.height;
          current.insertAfter = insertAfter;
          setDropIndicator({ key: target.key, insertAfter });
        } else {
          current.dropKey = null;
          setDropIndicator(null);
        }
      };

      const onUp = (upEvent: PointerEvent) => {
        const current = projectReorderRef.current;
        if (!current || current.pointerId !== upEvent.pointerId) return;
        if (current.armed) {
          upEvent.preventDefault();
          if (current.dropKey) {
            reorderProjectEntriesRef.current(
              current.projectKey,
              current.dropKey,
              current.insertAfter,
            );
          }
          finishProjectReorderPress({ keepClickSuppressed: true });
          return;
        }
        finishProjectReorderPress();
      };

      const onCancel = (cancelEvent: PointerEvent) => {
        const current = projectReorderRef.current;
        if (!current || current.pointerId !== cancelEvent.pointerId) return;
        finishProjectReorderPress();
      };

      const state: ProjectReorderPointerState = {
        pointerId: event.pointerId,
        projectKey,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        armed: false,
        dropKey: null,
        dropTop: 0,
        dropHeight: 0,
        insertAfter: false,
        onMove,
        onUp,
        onCancel,
      };
      projectReorderRef.current = state;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
    },
    [finishProjectReorderPress],
  );

  const moveProjectWithKeyboard = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, projectKey: string) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      const index = projectEntries.findIndex((entry) => entry.key === projectKey);
      const target = projectEntries[index + (event.key === "ArrowUp" ? -1 : 1)];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      reorderProjectEntries(projectKey, target.key, event.key === "ArrowDown");
    },
    [projectEntries, reorderProjectEntries],
  );

  const showSessionHoverCard = useCallback((
    session: SessionSummary,
    target: HTMLElement,
    temporary: boolean,
  ) => {
    const projectPath = session.projectPath ?? "";
    const normalizedProjectPath = normalizeProjectPath(projectPath);
    const entry = projectEntriesByPath.get(normalizedProjectPath ?? "");
    revealSessionHoverCard({
      session: { ...session, title: taskTitle(session.title) },
      target,
      temporary,
      space: temporary ? t("nav.hoverCardTemporarySpace") : entry?.name ?? projectName(projectPath),
      branch: entry?.branch,
    });
  }, [projectEntriesByPath, revealSessionHoverCard, t, taskTitle]);

  const temporarySessions = useMemo(
    () => filtered
      .filter((session) => !normalizeProjectPath(session.projectPath))
      .sort(compareSessions),
    [filtered, compareSessions],
  );
  const temporarySessionHistory = useMemo(
    () => temporarySessions.filter((session) => !pinnedSessionIds.has(session.id)),
    [temporarySessions, pinnedSessionIds],
  );
  // Exclude nested worker rows from Shift ranges and batch actions.
  const groupedWorkerIds = groupedProjectWorkerIds(projectEntries, pinnedSessionIds);
  const flatSessionOrder = useMemo(() => {
    const ids: string[] = [];
    for (const s of pinnedSessions) ids.push(s.id);
    for (const entry of projectEntries) {
      for (const s of entry.sessions) {
        if (!pinnedSessionIds.has(s.id) && !groupedWorkerIds.has(s.id)) ids.push(s.id);
      }
    }
    for (const s of temporarySessionHistory) ids.push(s.id);
    return ids;
  }, [pinnedSessions, projectEntries, pinnedSessionIds, temporarySessionHistory, groupedWorkerIds]);

  /** Handle multi-select click on a session row. Returns true if the click was consumed by multi-select. */
  const handleMultiSelectClick = (event: React.MouseEvent, sessionId: string): boolean => {
    const isMeta = event.metaKey || event.ctrlKey;
    const isShift = event.shiftKey;
    if (!isMeta && !isShift) {
      // Plain click: clear selection, let normal handler run.
      if (selectedIds.size > 0) setSelectedIds(new Set());
      lastClickedIdRef.current = sessionId;
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (isMeta && !isShift) {
      // Toggle individual item
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(sessionId)) next.delete(sessionId);
        else next.add(sessionId);
        return next;
      });
      lastClickedIdRef.current = sessionId;
      return true;
    }
    if (isShift) {
      // Range select from lastClickedId to current
      const anchor = lastClickedIdRef.current;
      if (!anchor) {
        setSelectedIds(new Set([sessionId]));
        lastClickedIdRef.current = sessionId;
        return true;
      }
      const startIdx = flatSessionOrder.indexOf(anchor);
      const endIdx = flatSessionOrder.indexOf(sessionId);
      if (startIdx === -1 || endIdx === -1) {
        setSelectedIds(new Set([sessionId]));
        lastClickedIdRef.current = sessionId;
        return true;
      }
      const lo = Math.min(startIdx, endIdx);
      const hi = Math.max(startIdx, endIdx);
      const range = flatSessionOrder.slice(lo, hi + 1);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of range) next.add(id);
        return next;
      });
      // Don't update lastClickedIdRef on shift-click so further shifts extend from same anchor
      return true;
    }
    return false;
  };

  // Clear multi-select when sessions list changes (e.g. after batch delete)
  const sessionIdSet = useMemo(() => new Set(sessions.map((s) => s.id)), [sessions]);
  useEffect(() => {
    if (selectedIds.size === 0) return;
    // Remove any selected ids that no longer exist
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (sessionIdSet.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setSelectedIds(next);
  }, [sessionIdSet]); // intentionally not including selectedIds to avoid loop

  const reportError = useCallback(
    (error: unknown) => {
      showToast(error instanceof Error ? error.message : String(error), {
        variant: "error",
      });
    },
    [showToast],
  );

  const focusComposer = useCallback(() => {
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
    });
  }, []);

  const selectProject = async (path: string): Promise<boolean> => {
    const normalized = normalizeProjectPath(path);
    if (!normalized) return false;
    if (normalized === activeProjectPath) return true;
    try {
      return Boolean(await activateProject(path));
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const selectProjectSession = async (session: SessionSummary): Promise<boolean> => {
    try {
      await selectSession(session.id);
      focusComposer();
      return true;
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const selectTemporarySession = async (sessionId: string) => {
    try {
      await selectSession(sessionId);
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  };

  const scheduleSessionPrefetch = (sessionId: string) => {
    window.clearTimeout(sessionPrefetchTimerRef.current);
    sessionPrefetchTimerRef.current = window.setTimeout(() => {
      void prefetchSession(sessionId).catch(() => undefined);
    }, 120);
  };

  const cancelSessionPrefetch = () => {
    window.clearTimeout(sessionPrefetchTimerRef.current);
    sessionPrefetchTimerRef.current = undefined;
  };

  const openSessionFromHover = useCallback(async (sessionId: string) => {
    cancelSessionPrefetch();
    hideSessionHoverCard();
    try {
      // A dead reference must fail visibly instead of selecting an empty chat.
      // The store's session list is the cheapest complete existence signal; an
      // unknown id still gets one detail read so a stale list cannot block a
      // session that really exists.
      const known = useAppStore.getState().sessions.some((session) => session.id === sessionId);
      if (!known) {
        // Only presence is read from this reply, so ask for the smallest window
        // the host accepts. The uncapped read moved every message of the
        // session over IPC to answer one boolean.
        const detail = await api.getSession(sessionId, { messageLimit: 1 });
        if (!detail.session) {
          reportError(new Error(t("sessionCollaboration.sessionMissing")));
          return;
        }
      }
      await selectSession(sessionId);
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  }, [focusComposer, hideSessionHoverCard, reportError, selectSession, t]);

  useEffect(() => cancelSessionPrefetch, []);

  const setCollapsed = (path: string, value: boolean) => {
    const normalized = normalizeProjectPath(path) || path;
    setProjectCollapsed(normalized, value);
    if (value) {
      setExpandedProjectSessions((previous) =>
        updateProjectSessionExpansion(previous, normalized, false),
      );
    }
  };

  const setSort = (next: SessionSort) => {
    setSessionSort(next);
    setProjectSort(next);
    closeMenus();
  };

  const toggleShowArchived = () => {
    const next = !showArchived;
    setSessionArchiveVisibility(next);
    closeMenus();
  };

  const expandProjectSessions = (projectKey: string) => {
    setExpandedProjectSessions((previous) =>
      updateProjectSessionExpansion(previous, projectKey, true),
    );
  };

  const toggleSessionPin = (session: SessionSummary) => {
    toggleSessionPinned(session.id);
    closeMenus(false);
    // Pinning moves a row between lists, replacing its previous DOM node.
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(
        `[data-sidebar-session-row="${CSS.escape(session.id)}"] [data-action="session-menu"]`,
      );
      const target = row && !row.closest('[aria-hidden="true"]')
        ? row
        : document.querySelector<HTMLElement>('[data-action="session-sort"]');
      target?.focus();
    });
  };

  const archiveSession = async (session: SessionSummary) => {
    const archived = sessionArchived(session, sessionMeta[session.id]);
    const wasActive = activeSessionId === session.id;
    const next =
      !archived && wasActive
        ? session.projectPath
          ? projectEntries
              .find((entry) => entry.key === normalizeProjectPath(session.projectPath))
              ?.sessions.find(
                (item) =>
                  item.id !== session.id &&
                  !sessionArchived(item, sessionMeta[item.id]),
              )
          : temporarySessions.find(
              (item) =>
                item.id !== session.id &&
                !sessionArchived(item, sessionMeta[item.id]),
            )
        : undefined;
    try {
      closeMenus();
      if (archived) {
        restoreSession(session.id);
        return;
      }
      if (wasActive && next) {
        if (!(await selectProjectSession(next))) return;
        archiveSessionAction(session.id);
        return;
      }
      if (wasActive) {
        // Archive first so an empty active slot is not reused as its own
        // replacement. Restore it if creating the fallback slot fails.
        archiveSessionAction(session.id);
        try {
          await newSession({ projectPath: session.projectPath ?? null });
        } catch (error) {
          restoreSession(session.id);
          throw error;
        }
        return;
      }
      archiveSessionAction(session.id);
    } catch (error) {
      reportError(error);
    }
  };

  const deleteSession = async (session: SessionSummary) => {
    closeMenus();
    const wasActive = activeSessionId === session.id;
    const sameScope = session.projectPath
      ? projectEntries.find(
          (entry) => entry.key === normalizeProjectPath(session.projectPath),
        )?.sessions ?? []
      : temporarySessions;
    const next = wasActive
      ? sameScope.find(
          (item) =>
            item.id !== session.id &&
            !sessionArchived(item, sessionMeta[item.id]),
        ) ?? projectEntries
          .flatMap((entry) => entry.sessions)
          .find(
            (item) =>
              item.id !== session.id &&
              !sessionArchived(item, sessionMeta[item.id]),
          )
      : undefined;
    try {
      await deleteSessionAction(session.id);
      if (wasActive) {
        if (next) await selectProjectSession(next);
        else await newSession({ projectPath: session.projectPath ?? null });
      }
    } catch (error) {
      reportError(error);
    }
  };

  /**
   * Two-step delete for one row's menu item. The first click arms the item and
   * relabels it; only the second click runs the delete, and the arm expires on
   * its own. The menu stays open between the two clicks.
   */
  const requestDeleteSession = (session: SessionSummary) => {
    if (armedDelete !== session.id) {
      setArmedDelete(session.id);
      return;
    }
    setArmedDelete(null);
    void deleteSession(session);
  };

  /** Batch delete: delete all selected sessions sequentially. */
  const batchDeleteSessions = async () => {
    const ids = [...selectedIds].filter((id) => !groupedWorkerIds.has(id));
    if (ids.length === 0) return;
    closeMenus();
    const toDelete = sessions.filter(
      (s) => ids.includes(s.id) && s.source !== "pi-native",
    );
    for (const session of toDelete) {
      try {
        await deleteSessionAction(session.id);
      } catch (error) {
        reportError(error);
      }
    }
    // If we deleted the active session, create or select a fallback
    if (ids.includes(activeSessionId ?? "")) {
      const remaining = sessions.find(
        (s) => !ids.includes(s.id) && !sessionArchived(s, sessionMeta[s.id]),
      );
      try {
        if (remaining) await selectSession(remaining.id);
        else await newSession({ projectPath: null });
      } catch (error) {
        reportError(error);
      }
    }
    setSelectedIds(new Set());
  };

  /** Batch archive: archive all selected sessions. */
  const batchArchiveSessions = async () => {
    const ids = [...selectedIds].filter((id) => !groupedWorkerIds.has(id));
    if (ids.length === 0) return;
    closeMenus();
    for (const id of ids) {
      const session = sessions.find((s) => s.id === id);
      if (!session) continue;
      const alreadyArchived = sessionArchived(session, sessionMeta[session.id]);
      if (alreadyArchived) continue;
      archiveSessionAction(id);
    }
    // If we archived the active session (and it wasn't already archived), select a fallback
    const activeWasArchived = (() => {
      if (!activeSessionId || !ids.includes(activeSessionId)) return false;
      const s = sessions.find((s) => s.id === activeSessionId);
      return s ? !sessionArchived(s, sessionMeta[s.id]) : false;
    })();
    if (activeWasArchived) {
      const remaining = sessions.find(
        (s) => !ids.includes(s.id) && !sessionArchived(s, sessionMeta[s.id]),
      );
      try {
        if (remaining) await selectSession(remaining.id);
        else await newSession({ projectPath: null });
      } catch (error) {
        reportError(error);
      }
    }
    setSelectedIds(new Set());
  };

  /** Always route project deletion through the explicit confirmation dialog. */
  const requestDeleteProject = (entry: ProjectEntry) => {
    closeMenus(false);
    setDeleteProjectFor(entry);
  };

  const openProjectFolder = async (entry: ProjectEntry) => {
    closeMenus(false);
    try {
      await api.openProjectFolder(entry.path);
    } catch (error) {
      reportError(error);
    }
  };

  const editProjectEntry = (entry: ProjectEntry, name: string) => {
    renameProject(entry.path, name);
  };

  const forkSession = async (session: SessionSummary) => {
    if (!sessionAllows(session, "canEditMessages")) return;
    closeMenus(false);
    try {
      await forkSessionAction(session.id);
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  };

  const copyConversationId = async (session: SessionSummary) => {
    try {
      await navigator.clipboard.writeText(session.id);
      showToast(t("chat.copied"));
    } catch (error) {
      reportError(error);
    }
    closeMenus();
  };

  /**
   * The link another conversation references: pasting it into a Composer draft
   * carries a bounded excerpt of this conversation into that turn (issue #1324).
   */
  const copySessionLink = async (session: SessionSummary) => {
    try {
      await navigator.clipboard.writeText(formatSessionLink(session.id));
      showToast(t("chat.copied"));
    } catch (error) {
      reportError(error);
    }
    closeMenus();
  };

  const copyTextToClipboard = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showToast(t("chat.copied"));
    } catch (error) {
      reportError(error);
    }
    closeMenus();
  };

  const copySessionPath = async (session: SessionSummary) => {
    if (false) return;
    try {
      const { path } = await api.getSessionScratchPath(session.id);
      await copyTextToClipboard(path);
    } catch (error) {
      reportError(error);
      closeMenus();
    }
  };

  const openSessionPath = async (session: SessionSummary) => {
    if (false) return;
    closeMenus(false);
    try {
      await api.openSessionScratchPath(session.id);
    } catch (error) {
      reportError(error);
    }
  };

  const toggleProjectPin = (entry: ProjectEntry) => {
    toggleProjectPinned(entry.path);
    closeMenus();
  };

  const archiveProject = async (entry: ProjectEntry) => {
    const archived = Boolean(entry.meta.archived);
    const wasActive = entry.active;
    const next = !archived
      ? projectEntries.find(
          (candidate) =>
            candidate.key !== entry.key && !candidate.meta.archived,
        )
      : undefined;
    try {
      closeMenus();
      if (archived) {
        restoreProject(entry.path);
        return;
      }
      // Move the visible context before hiding the active project. This
      // prevents an archived, invisible project from remaining active.
      if (wasActive) {
        if (next) {
          if (!(await selectProject(next.path))) return;
        } else {
          await clearProject();
        }
      }
      archiveProjectAction(entry.path);
    } catch (error) {
      reportError(error);
    }
  };

  const createSession = async (options?: { projectPath?: string | null }) => {
    try {
      await newSession(options);
      focusComposer();
    } catch (error) {
      reportError(error);
    }
  };

  const createProjectSession = async (path: string) => {
    await createSession({ projectPath: path });
  };

  const openProjectPicker = async () => {
    try {
      await openProject();
    } catch (error) {
      reportError(error);
    }
  };

  const moveSessionToProject = useCallback(
    async (sessionId: string, projectPath: string, projectName: string) => {
      // A running turn owns the current project's instructions, tools, and
      // working directory; the host rejects the move as well.
      if (runningSessions[sessionId]) {
        showToast(
          t("nav.moveRunningSessionBlocked", {
            defaultValue: "Stop the running session before moving it.",
          }),
          { variant: "warning" },
        );
        return;
      }
      try {
        const moved = await moveSessionProject(sessionId, projectPath);
        if (!moved) {
          showToast(
            t("nav.moveSessionUnavailable", {
              defaultValue: "This session cannot move to that project.",
            }),
            { variant: "warning" },
          );
          return;
        }
        showToast(
          t("nav.sessionMoved", {
            name: projectName,
            defaultValue: "Moved to " + projectName,
          }),
          { variant: "success" },
        );
      } catch (error) {
        reportError(error);
      }
    },
    [moveSessionProject, reportError, runningSessions, showToast, t],
  );

  const beginSessionDrag = useCallback(
    (event: ReactDragEvent<HTMLDivElement>, sessionId: string) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(SESSION_DRAG_MIME, sessionId);
      event.dataTransfer.setData("text/plain", sessionId);
      setDraggingSessionId(sessionId);
    },
    [],
  );

  const endSessionDrag = useCallback(() => {
    setDraggingSessionId(null);
    setDropProjectKey(null);
  }, []);

  // A dragged row can unmount before its own `dragend` fires (sort refresh,
  // archive, delete), which would otherwise leave the drag session and the
  // group highlight active for the next, unrelated drag.
  useEffect(() => {
    if (!draggingSessionId) return;
    const clearDragState = () => {
      setDraggingSessionId(null);
      setDropProjectKey(null);
    };
    window.addEventListener("dragend", clearDragState);
    window.addEventListener("drop", clearDragState, true);
    return () => {
      window.removeEventListener("dragend", clearDragState);
      window.removeEventListener("drop", clearDragState, true);
    };
  }, [draggingSessionId]);

  const sessionIdFromDrag = (dataTransfer: DataTransfer): string | null => {
    try {
      return dataTransfer.getData(SESSION_DRAG_MIME) || null;
    } catch {
      return null;
    }
  };

  const sessionIdForDragOver = (
    dataTransfer: DataTransfer,
    localSessionId: string | null,
  ): string | null => {
    if (!Array.from(dataTransfer.types).includes(SESSION_DRAG_MIME)) return null;
    return sessionIdFromDrag(dataTransfer) ?? localSessionId;
  };

  // A project group accepts a session row from another group. The current
  // group is not a drop target so a drag within one project is a no-op.
  const onProjectDropTargetOver = (
    event: ReactDragEvent<HTMLElement>,
    entry: ProjectEntry,
  ) => {
    const sessionId = sessionIdForDragOver(event.dataTransfer, draggingSessionId);
    if (!sessionId) return;
    const dragged = sessions.find((item) => item.id === sessionId);
    if (!dragged || normalizeProjectPath(dragged.projectPath) === entry.key) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropProjectKey(entry.key);
  };

  const onProjectDropTargetLeave = (entry: ProjectEntry) => {
    setDropProjectKey((current) => (current === entry.key ? null : current));
  };

  const onProjectDropTargetDrop = (
    event: ReactDragEvent<HTMLElement>,
    entry: ProjectEntry,
  ) => {
    // The transfer payload is authoritative: a stale dragging id must never
    // move a session the user did not drag.
    const sessionId = sessionIdFromDrag(event.dataTransfer);
    setDraggingSessionId(null);
    setDropProjectKey(null);
    const dragged = sessionId
      ? sessions.find((item) => item.id === sessionId)
      : undefined;
    // Without a session payload this is a native folder drop for the projects
    // list, which the container handles.
    if (!dragged) return;
    event.preventDefault();
    event.stopPropagation();
    void moveSessionToProject(dragged.id, entry.path, entry.name);
  };

  // Native folder drops on the projects list add or switch to that project.
  const onProjectsAreaDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setProjectsDropActive(true);
  };

  const onProjectsAreaDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setProjectsDropActive(false);
  };

  const onProjectsAreaDrop = async (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setProjectsDropActive(false);
    const directories = composerDropItems(event.dataTransfer, api.getDroppedFilePath)
      .filter((item) => item.isDirectory && item.path);
    if (!directories.length) {
      showToast(
        t("nav.dropFolderToAddProject", {
          defaultValue: "Drop a folder to add it as a project.",
        }),
        { variant: "warning" },
      );
      return;
    }
    for (const directory of directories) {
      try {
        await activateProject(directory.path!);
      } catch (error) {
        reportError(error);
      }
    }
  };

  const addSelectedSession = useCallback((sessionId: string) => {
    setSelectedIds((prev) => new Set([...prev, sessionId]));
  }, []);

  const isReorderingProject = useCallback(
    () => Boolean(projectReorderRef.current),
    [],
  );

  const sessionRowProps = {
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
    sessionHoverCardId: sessionHoverCard?.session.id ?? null,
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
  };

  return (
    <aside
      className={cx("sidebar", "sidebar-surface", className)}
      data-window-blur={windowFocused ? undefined : "true"}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="sidebar-header">
        <TooltipButton
          type="button"
          className="brand no-drag"
          data-nav="home"
          tooltip={t("nav.home")}
          ariaLabel={t("nav.home")}
          onClick={() => setPage("chat")}
        >
          <BrandLogo size={20} />
          <span>{t("app.shellName")}</span>
        </TooltipButton>
        <div className="sidebar-header-actions no-drag">
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square"
            tooltip={
              sidebarToggleShortcut
                ? `${t("nav.collapseSidebar")} (${sidebarToggleShortcut})`
                : t("nav.collapseSidebar")
            }
            ariaLabel={t("nav.collapseSidebar")}
            aria-expanded={true}
            data-nav="toggle-sidebar"
            onClick={onToggleSidebar}
          >
            <IconSidebar size={15} />
          </TooltipButton>
        </div>
      </div>

      <div className="sidebar-body no-drag">
        <nav className="sidebar-top-nav" aria-label={t("nav.home")}>
          <button
            type="button"
            className="nav-item sidebar-top-nav-item"
            data-nav="new-task"
            title={
              newTaskShortcut
                ? t("nav.actionWithShortcut", {
                    action: t("nav.newTask"),
                    shortcut: newTaskShortcut,
                  })
                : undefined
            }
            onClick={() => {
              if (onNewTask) onNewTask();
              else void createSession();
            }}
          >
            <IconNewSession size={15} aria-hidden />
            <span className="sidebar-top-nav-label">{t("nav.newTask")}</span>
            {newTaskShortcut ? (
              <span className="sidebar-top-nav-shortcut" aria-hidden>
                {newTaskShortcut}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            className={cx("nav-item sidebar-top-nav-item", page === "scheduled" && "active")}
            data-nav="scheduled"
            aria-pressed={page === "scheduled"}
            onClick={() => setPage("scheduled")}
          >
            <IconClock size={15} aria-hidden />
            <span className="sidebar-top-nav-label">{t("scheduled.title")}</span>
          </button>
          <button
            type="button"
            className={cx("nav-item sidebar-top-nav-item", page === "plugins" && "active")}
            data-nav="plugins"
            aria-pressed={page === "plugins"}
            onClick={() =>
              page === "plugins"
                ? (canNavBack() ? navBack() : setPage("chat"))
                : setPage("plugins")
            }
          >
            <IconPlug size={15} aria-hidden />
            <span className="sidebar-top-nav-label">{t("nav.plugins")}</span>
          </button>
        </nav>

        {pinnedSessions.length > 0 ? (
          <section
            className="sidebar-pinned-sessions"
            aria-labelledby="sidebar-pinned-label"
            data-sidebar-session-section="pinned"
          >
            <div className="sidebar-list-toolbar sidebar-list-toolbar-secondary">
              <span id="sidebar-pinned-label" className="sidebar-list-label">
                {t("nav.pinnedSessions")}
              </span>
            </div>
            <div className="sidebar-session-group-body pinned" onScroll={() => closeMenus(false)}>
              <SidebarSessionRows
                {...sessionRowProps}
                items={pinnedSessions}
                options={{ global: true }}
              />
            </div>
          </section>
        ) : null}

        <section
          className="sidebar-standalone-sessions"
          aria-labelledby="sidebar-standalone-sessions-label"
          data-sidebar-session-section="temporary"
        >
          <div
            className="sidebar-list-toolbar sidebar-list-toolbar-secondary"
            data-sidebar-section="sessions"
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              openSectionMenu("sessions", event.clientX, event.clientY);
            }}
            onPointerDown={(event) => {
              // Keep native drag/text selection from eating the secondary click path.
              if (event.button === 2) event.preventDefault();
            }}
          >
            <span id="sidebar-standalone-sessions-label" className="sidebar-list-label">
              {t("nav.sessions", { defaultValue: "Sessions" })}
            </span>
            <div className="sidebar-toolbar-actions">
              <div className="sidebar-menu-wrap">
                <TooltipButton
                  type="button"
                  className={`sidebar-toolbar-button ${sortOpen ? "active" : ""}`}
                  data-action="session-sort"
                  ariaLabel={t("nav.sortSessions", { defaultValue: "Sort sessions" })}
                  tooltip={t("nav.sortSessions", { defaultValue: "Sort sessions" })}
                  aria-haspopup="menu"
                  aria-expanded={sortOpen}
                  onClick={(event) => {
                    if (sortOpen) {
                      closeMenus();
                      return;
                    }
                    placeMenu(event);
                    menuTriggerRef.current = event.currentTarget;
                    setSessionMenu(null);
                    setProjectMenu(null);
                    setSectionMenu(null);
                    setSortOpen(true);
                  }}
                >
                  <IconArrowUpDown size={14} />
                </TooltipButton>
              </div>
              <TooltipButton
                type="button"
                className="sidebar-toolbar-button"
                data-action="new-standalone-session"
                tooltip={t("nav.newTemporarySession")}
                ariaLabel={t("nav.newTemporarySession")}
                onClick={() => void createSession({ projectPath: null })}
              >
                <IconNewSession size={14} />
              </TooltipButton>
            </div>
          </div>
          <div
            className="sidebar-session-group-body standalone"
            onScroll={() => {
              if (sessionMenu || projectMenu || sectionMenu || sortOpen) closeMenus(false);
            }}
            onContextMenu={(event) => {
              if ((event.target as Element).closest?.("[data-sidebar-session-row]")) return;
              event.preventDefault();
              event.stopPropagation();
              openSectionMenu("sessions", event.clientX, event.clientY);
            }}
          >
            {temporarySessionHistory.length > 0 ? (
              <SidebarSessionRows
                {...sessionRowProps}
                items={temporarySessionHistory}
                options={{ temporary: true }}
              />
            ) : temporarySessions.length === 0 ? (
              <div className="sidebar-session-empty">{t("nav.noTemporarySessions")}</div>
            ) : null}
          </div>
        </section>

        <div
          className="sidebar-list-toolbar"
          data-sidebar-section="projects"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openSectionMenu("projects", event.clientX, event.clientY);
          }}
          onPointerDown={(event) => {
            if (event.button === 2) event.preventDefault();
          }}
        >
          <span className="sidebar-list-label">{t("nav.projects")}</span>
          <TooltipButton
            type="button"
            className="sidebar-toolbar-button"
            data-action="new-project"
            tooltip={t("nav.newProject")}
            ariaLabel={t("nav.newProject")}
            onClick={() => void openProjectPicker()}
          >
            <IconNewProject size={14} />
          </TooltipButton>
        </div>

        <div
          className={`sidebar-session-groups min-h-0 flex-1 overflow-auto px-0.5 ${projectsDropActive ? "is-drop-target" : ""}`}
          onScroll={() => {
            if (sessionMenu || projectMenu || sectionMenu || sortOpen) closeMenus(false);
          }}
          onContextMenu={(event) => {
            if (
              (event.target as Element).closest?.(
                "[data-sidebar-session-row], [data-sidebar-project-group]",
              )
            ) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            openSectionMenu("projects", event.clientX, event.clientY);
          }}
          onDragEnter={(event) => {
            if (hasComposerFileDrag(event.dataTransfer)) event.preventDefault();
          }}
          onDragOver={onProjectsAreaDragOver}
          onDragLeave={onProjectsAreaDragLeave}
          onDrop={onProjectsAreaDrop}
        >
          {projectEntries.length > 0 ? (
            projectEntries.map((entry) => (
              <SidebarProjectGroup
                key={entry.key}
                entry={entry}
                projectCollapsed={projectCollapsed}
                projectMenu={projectMenu}
                expandedProjectSessions={expandedProjectSessions}
                pinnedSessionIds={pinnedSessionIds}
                runningAffordances={runningAffordances}
                showLastReplyDate={settings?.sidebarSessionTime === true}
                dropProjectKey={dropProjectKey}
                draggingProjectKey={draggingProjectKey}
                dropIndicator={dropIndicator}
                isReorderingProject={isReorderingProject}
                suppressProjectTitleClickRef={suppressProjectTitleClickRef}
                sessionRowProps={sessionRowProps}
                selectProject={selectProject}
                setCollapsed={setCollapsed}
                expandProjectSessions={expandProjectSessions}
                beginProjectReorderPress={beginProjectReorderPress}
                moveProjectWithKeyboard={moveProjectWithKeyboard}
                onProjectDropTargetOver={onProjectDropTargetOver}
                onProjectDropTargetLeave={onProjectDropTargetLeave}
                onProjectDropTargetDrop={onProjectDropTargetDrop}
                placeMenu={placeMenu}
                placeMenuAtPoint={placeMenuAtPoint}
                openProjectRowMenu={openProjectRowMenu}
                closeMenus={closeMenus}
                createProjectSession={createProjectSession}
              />
            ))
          ) : (
            <section className="sidebar-session-group" aria-labelledby="sidebar-project-group-label">
              <div className="sidebar-session-group-header">
                <button type="button" id="sidebar-project-group-label" className="sidebar-session-group-title" onClick={() => void openProjectPicker()}>
                  <IconFolder size={13} />
                  <span>{t("project.open")}</span>
                </button>
              </div>
            </section>
          )}
        </div>

        <div className="sidebar-footer no-drag">
          <div className="footer-actions">
            <button
              type="button"
              className={cx("footer-action footer-action-settings", page === "settings" && "active")}
              data-nav="settings"
              onClick={() => setPage("settings")}
              aria-pressed={page === "settings"}
            >
              <IconSettings size={15} aria-hidden />
              <span className="footer-action-label">{t("nav.settings")}</span>
            </button>
          </div>

          <span className="footer-build" data-nav="build">{buildLabel}</span>
        </div>
      </div>
      <SidebarFloatingMenus
        sessions={sessions}
        projectEntries={projectEntries}
        sessionMeta={sessionMeta}
        runningSessions={runningSessions}
        settings={settings}
        displaySessionSort={displaySessionSort}
        showArchived={showArchived}
        sortOpen={sortOpen}
        sessionMenu={sessionMenu}
        projectMenu={projectMenu}
        sectionMenu={sectionMenu}
        menuPosition={menuPosition}
        setMenuPosition={setMenuPosition}
        selectedIds={selectedIds}
        armedDelete={armedDelete}
        setArmedDelete={setArmedDelete}
        closeMenus={closeMenus}
        taskTitle={taskTitle}
        setSort={setSort}
        toggleShowArchived={toggleShowArchived}
        createSession={createSession}
        openProjectPicker={openProjectPicker}
        setRenameFor={setRenameFor}
        toggleSessionPin={toggleSessionPin}
        archiveSession={archiveSession}
        forkSession={forkSession}
        copyConversationId={copyConversationId}
        copySessionPath={copySessionPath}
        copySessionLink={copySessionLink}
        openSessionPath={openSessionPath}
        requestDeleteSession={requestDeleteSession}
        batchArchiveSessions={batchArchiveSessions}
        batchDeleteSessions={batchDeleteSessions}
        openProjectFolder={openProjectFolder}
        setEditProjectFor={setEditProjectFor}
        toggleProjectPin={toggleProjectPin}
        archiveProject={archiveProject}
        copyTextToClipboard={copyTextToClipboard}
        requestDeleteProject={requestDeleteProject}
      />
      {sessionHoverCard ? (
        <SessionHoverCard
          key={sessionHoverCard.session.id}
          card={sessionHoverCard}
          runningSessions={runningSessions}
          pendingPermissions={pendingPermissions}
          refreshProject={refreshProject}
          onOpenSession={openSessionFromHover}
          keepVisible={keepSessionHoverCardVisible}
          scheduleHide={scheduleSessionHoverCardHide}
          registerDismissGuard={registerSessionHoverCardDismissGuard}
        />
      ) : null}
      <WorktreeDialogs />
      <WorktreeBehindWatcher />
      {renameFor ? (
        <SessionRenameDialog
          session={renameFor}
          onClose={() => setRenameFor(null)}
          onSave={(title) => renameSession(renameFor.id, title)}
          onError={reportError}
        />
      ) : null}
      {editProjectFor ? (
        <ProjectEditDialog
          project={editProjectFor}
          onClose={() => setEditProjectFor(null)}
          onSaved={(group) => {
            editProjectEntry(editProjectFor, group.name);
            // A promoted primary owns the group name from now on, so the entry
            // that opens there later already carries it.
            if (
              normalizeProjectPath(editProjectFor.path) !==
              normalizeProjectPath(group.primaryPath)
            ) {
              renameProject(group.primaryPath, group.name);
            }
          }}
          onError={reportError}
        />
      ) : null}
      {deleteProjectFor ? (
        <ProjectDeleteDialog
          project={{
            name: deleteProjectFor.name,
            path: deleteProjectFor.path,
            sessionCount: deleteProjectFor.sessions.length,
          }}
          runningSessionIds={deleteProjectFor.sessions
            .filter((session) => runningSessions[session.id] === true)
            .map((session) => session.id)}
          onClose={() => setDeleteProjectFor(null)}
          onDeleted={() => {
            setDeleteProjectFor(null);
            showToast(t("project.deleted", { name: deleteProjectFor.name }), {
              variant: "success",
            });
          }}
          onError={reportError}
        />
      ) : null}
      <div
        className={cx("sidebar-resize-handle no-drag", sidebarResizing && "is-resizing")}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("nav.resizeSidebar")}
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={clampSidebarWidth(widthMax, widthMax)}
        aria-valuenow={clampSidebarWidth(sidebarWidth, widthMax)}
        aria-valuetext={t("nav.sidebarWidth", { width: clampSidebarWidth(sidebarWidth, widthMax) })}
        tabIndex={0}
        onPointerDown={startSidebarResize}
        onPointerMove={moveSidebarResize}
        onPointerUp={endSidebarResize}
        onPointerCancel={cancelSidebarResize}
        onLostPointerCapture={cancelSidebarResize}
        onKeyDown={handleSidebarResizeKeyDown}
        onDoubleClick={resetSidebarWidth}
      />
    </aside>
  );
}
