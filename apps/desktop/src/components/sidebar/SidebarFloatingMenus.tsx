import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, SessionSummary } from "@loom/shared";
import { sessionAllows } from "../../lib/session-capabilities";
import { portalToBody } from "../../lib/portal-visibility";
import { placeSidebarFloatingMenuTop } from "../../lib/sidebar-floating-menu";
import {
  sidebarMenuAction,
  sidebarMenuCheck,
  sidebarMenuGroup,
  sidebarMenuSection,
  sidebarMenuSubmenu,
  type SidebarMenuPanelContent,
} from "../../lib/sidebar-menu";
import type { SessionMeta, SessionSort } from "../../lib/sidebar-preferences";
import { sessionArchived, sessionPinned } from "../../lib/sidebar-session-groups";
import {
  useWorktreeDeleteLossText,
  useWorktreeProjectMenuItems,
  useWorktreeSessionMenuItems,
} from "../../features/worktree/WorktreeSidebarParts";
import { SidebarMenuPanel, sidebarMenuKeyDown } from "../SidebarMenuPanel";
import {
  IconArchive,
  IconArchiveRestore,
  IconBranch,
  IconCopy,
  IconFolder,
  IconNewProject,
  IconNewSession,
  IconPencil,
  IconPin,
  IconTrash,
  IconX,
} from "../icons";
import type { ProjectEntry, SidebarMenuPosition } from "./types";

export type SidebarFloatingMenusProps = {
  sessions: SessionSummary[];
  projectEntries: ProjectEntry[];
  sessionMeta: Record<string, SessionMeta>;
  runningSessions: Record<string, boolean>;
  settings: AppSettings | null | undefined;
  displaySessionSort: Exclude<SessionSort, "manual">;
  showArchived: boolean;
  sortOpen: boolean;
  sessionMenu: string | null;
  projectMenu: string | null;
  sectionMenu: "sessions" | "projects" | null;
  menuPosition: SidebarMenuPosition | null;
  setMenuPosition: Dispatch<SetStateAction<SidebarMenuPosition | null>>;
  selectedIds: Set<string>;
  armedDelete: string | null;
  setArmedDelete: (target: string | null) => void;
  closeMenus: (restoreFocus?: boolean) => void;
  taskTitle: (title?: string | null) => string;
  setSort: (next: SessionSort) => void;
  toggleShowArchived: () => void;
  createSession: (options?: { projectPath?: string | null }) => Promise<void>;
  openProjectPicker: () => Promise<void>;
  setRenameFor: (session: SessionSummary | null) => void;
  toggleSessionPin: (session: SessionSummary) => void;
  archiveSession: (session: SessionSummary) => Promise<void>;
  forkSession: (session: SessionSummary) => Promise<void>;
  copyConversationId: (session: SessionSummary) => Promise<void>;
  copySessionPath: (session: SessionSummary) => Promise<void>;
  copySessionLink: (session: SessionSummary) => Promise<void>;
  openSessionPath: (session: SessionSummary) => Promise<void>;
  requestDeleteSession: (session: SessionSummary) => void;
  batchArchiveSessions: () => Promise<void>;
  batchDeleteSessions: () => Promise<void>;
  openProjectFolder: (entry: ProjectEntry) => Promise<void>;
  setEditProjectFor: (entry: ProjectEntry | null) => void;
  toggleProjectPin: (entry: ProjectEntry) => void;
  archiveProject: (entry: ProjectEntry) => Promise<void>;
  copyTextToClipboard: (value: string) => Promise<void>;
  requestDeleteProject: (entry: ProjectEntry) => void;
};

export function SidebarFloatingMenus({
  sessions,
  projectEntries,
  sessionMeta,
  runningSessions,
  settings,
  displaySessionSort,
  showArchived,
  sortOpen,
  sessionMenu,
  projectMenu,
  sectionMenu,
  menuPosition,
  setMenuPosition,
  selectedIds,
  armedDelete,
  setArmedDelete,
  closeMenus,
  taskTitle,
  setSort,
  toggleShowArchived,
  createSession,
  openProjectPicker,
  setRenameFor,
  toggleSessionPin,
  archiveSession,
  forkSession,
  copyConversationId,
  copySessionPath,
  copySessionLink,
  openSessionPath,
  requestDeleteSession,
  batchArchiveSessions,
  batchDeleteSessions,
  openProjectFolder,
  setEditProjectFor,
  toggleProjectPin,
  archiveProject,
  copyTextToClipboard,
  requestDeleteProject,
}: SidebarFloatingMenusProps) {
  const { t } = useTranslation();
  const menuFirstItemRef = useRef<HTMLButtonElement | null>(null);
  const floatingMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!sortOpen && !sessionMenu && !projectMenu && !sectionMenu) return;
    const onPointer = (e: PointerEvent) => {
      // Right-click must not dismiss first; contextmenu handlers reopen create menus.
      if (e.button === 2 || (e.pointerType === "mouse" && e.buttons === 2)) return;
      const target = e.target as Node;
      if ((target as Element)?.closest?.(".sidebar-popover, .sidebar-row-menu")) return;
      closeMenus(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      closeMenus();
    };
    const onViewportChange = () => closeMenus(false);
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [sortOpen, sessionMenu, projectMenu, sectionMenu, closeMenus]);

  useEffect(() => {
    if (!sessionMenu && !projectMenu && !sectionMenu && !sortOpen) return;
    requestAnimationFrame(() => menuFirstItemRef.current?.focus());
  }, [sessionMenu, projectMenu, sectionMenu, sortOpen]);

  const menuAnchorTop = menuPosition?.anchorTop;
  const menuAnchorBottom = menuPosition?.anchorBottom;

  useLayoutEffect(() => {
    if (menuAnchorTop === undefined || menuAnchorBottom === undefined) return;
    const menu = floatingMenuRef.current;
    if (!menu) return;

    const reposition = () => {
      const top = placeSidebarFloatingMenuTop(
        { top: menuAnchorTop, bottom: menuAnchorBottom },
        menu.getBoundingClientRect().height,
        window.innerHeight,
      );
      setMenuPosition((current) =>
        current && current.top !== top ? { ...current, top } : current,
      );
    };

    reposition();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reposition);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [
    menuAnchorTop,
    menuAnchorBottom,
    sessionMenu,
    projectMenu,
    sectionMenu,
    sortOpen,
    setMenuPosition,
  ]);

  /**
   * The row menu acts on the selection while a multi-selection is open, so the
   * panel's items come from the selection rather than from the clicked row.
   */
  const batchSelected = Boolean(
    sessionMenu && selectedIds.size > 1 && selectedIds.has(sessionMenu),
  );

  /**
   * Repository rows of the open menu. Both builders run every render, but they
   * key their probes and reads to the open target, so a closed menu reads
   * nothing; `onDone` is the sidebar's own close path.
   */
  const menuSession = sessionMenu
    ? sessions.find((item) => item.id === sessionMenu)
    : undefined;
  const sessionWorktreeItems = useWorktreeSessionMenuItems({
    sessionId: menuSession?.id ?? "",
    title: taskTitle(menuSession?.title),
    worktree: menuSession?.worktree,
    running: Boolean(menuSession && runningSessions[menuSession.id]),
    onDone: () => closeMenus(false),
  });
  const sessionDeleteLoss = useWorktreeDeleteLossText(
    menuSession?.worktree && armedDelete === menuSession.id ? menuSession.id : "",
  );
  const menuProject = projectMenu
    ? projectEntries.find((item) => item.key === projectMenu)
    : undefined;
  const projectIsolationItems = useWorktreeProjectMenuItems({
    projectPath: menuProject?.path ?? "",
    projectName: menuProject?.name ?? "",
    onDone: () => closeMenus(false),
  });

  const onMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      sidebarMenuKeyDown(event, closeMenus);
    },
    [closeMenus],
  );

  const menuSortLabel = useCallback(
    (value: Exclude<SessionSort, "manual"> | "created") =>
      value === "recent"
        ? t("nav.sortRecent", { defaultValue: "Recently updated" })
        : value === "oldest"
          ? t("nav.sortOldest", { defaultValue: "Oldest first" })
          : value === "name"
            ? t("nav.sortName", { defaultValue: "Name" })
            : t("nav.sortCreated", { defaultValue: "Created date" }),
    [t],
  );

  const sessionMenuContent = useCallback(
    (session: SessionSummary): SidebarMenuPanelContent => {
      const meta = sessionMeta[session.id] ?? {};
      const archived = sessionArchived(session, meta);
      const pinned = sessionPinned(session, meta);
      const native = session.source === "pi-native";
      const gitItems = [
        ...(native || !sessionAllows(session, "canEditMessages")
          ? []
          : [
              sidebarMenuAction({
                id: "fork-session",
                label: t("nav.createBranch"),
                icon: <IconBranch size={14} />,
                title: t("nav.createBranch"),
                disabled: Boolean(runningSessions[session.id]),
                onSelect: () => void forkSession(session),
              }),
            ]),
        ...sessionWorktreeItems,
      ];
      return {
        label: t("nav.sessionActions", { defaultValue: "Session actions" }),
        items: [
          ...(native
            ? []
            : [
                sidebarMenuAction({
                  id: "rename-session",
                  label: t("nav.renameTask", { defaultValue: "Rename task" }),
                  icon: <IconPencil size={14} />,
                  onSelect: () => {
                    closeMenus(false);
                    setRenameFor(session);
                  },
                }),
              ]),
          sidebarMenuAction({
            id: "toggle-session-pin",
            label: pinned
              ? t("nav.unpinTask", { defaultValue: "Unpin" })
              : t("nav.pinTask", { defaultValue: "Pin" }),
            icon: <IconPin size={14} />,
            onSelect: () => toggleSessionPin(session),
          }),
          sidebarMenuAction({
            id: "toggle-session-archive",
            label: archived
              ? t("nav.restoreTask", { defaultValue: "Restore" })
              : t("nav.archiveTask", { defaultValue: "Archive" }),
            icon: archived ? <IconArchiveRestore size={14} /> : <IconArchive size={14} />,
            onSelect: () => void archiveSession(session),
          }),
          ...(gitItems.length
            ? [
                sidebarMenuSubmenu({
                  id: "session-git",
                  label: t("worktree.menu.group", { defaultValue: "Git" }),
                  icon: <IconBranch size={14} />,
                  items: gitItems,
                }),
              ]
            : []),
          sidebarMenuSubmenu({
            id: "session-copy",
            label: t("chat.copy", { defaultValue: "Copy" }),
            icon: <IconCopy size={14} />,
            items: [
              sidebarMenuAction({
                id: "copy-conversation-id",
                label: t("nav.copyConversationId"),
                icon: <IconCopy size={14} />,
                onSelect: () => void copyConversationId(session),
              }),
              sidebarMenuAction({
                id: "copy-session-path",
                label: t("nav.copySessionPath"),
                icon: <IconFolder size={14} />,
                onSelect: () => void copySessionPath(session),
              }),
              sidebarMenuAction({
                id: "copy-session-link",
                label: t("nav.copySessionLink"),
                icon: <IconCopy size={14} />,
                onSelect: () => void copySessionLink(session),
              }),
            ],
          }),
          ...(settings?.developerMode === true
            ? [
                sidebarMenuAction({
                  id: "open-session-path",
                  label: t("nav.openSessionPath"),
                  icon: <IconFolder size={14} />,
                  onSelect: () => void openSessionPath(session),
                }),
              ]
            : []),
          ...(native
            ? []
            : [
                sidebarMenuSubmenu({
                  id: "session-danger",
                  label: t("nav.dangerZone", { defaultValue: "Danger zone" }),
                  icon: <IconTrash size={14} />,
                  items: [
                    sidebarMenuAction({
                      id: "delete-session",
                      label:
                        armedDelete === session.id
                          ? t("nav.deleteTaskConfirm", { defaultValue: "Delete?" })
                          : t("nav.deleteTask", { defaultValue: "Delete" }),
                      icon: <IconX size={14} />,
                      danger: true,
                      armed: armedDelete === session.id,
                      onSelect: () => requestDeleteSession(session),
                    }),
                  ],
                  notes: sessionDeleteLoss
                    ? [{ id: "session-delete-loss", text: sessionDeleteLoss }]
                    : undefined,
                }),
              ]),
        ],
      };
    },
    [
      armedDelete,
      archiveSession,
      closeMenus,
      copyConversationId,
      copySessionLink,
      copySessionPath,
      forkSession,
      openSessionPath,
      requestDeleteSession,
      runningSessions,
      sessionDeleteLoss,
      sessionMeta,
      sessionWorktreeItems,
      setRenameFor,
      settings?.developerMode,
      t,
      toggleSessionPin,
    ],
  );

  const projectMenuContent = useCallback(
    (entry: ProjectEntry): SidebarMenuPanelContent => {
      const archived = Boolean(entry.meta.archived);
      return {
        label: t("project.openActions", { name: entry.name }),
        items: [
          sidebarMenuAction({
            id: "open-project-folder",
            label: t("project.openFolder", { defaultValue: "Open folder" }),
            icon: <IconFolder size={14} />,
            onSelect: () => void openProjectFolder(entry),
          }),
          sidebarMenuAction({
            id: "edit-project",
            label: t("project.edit", { defaultValue: "Edit project" }),
            icon: <IconPencil size={14} />,
            onSelect: () => {
              closeMenus(false);
              setEditProjectFor(entry);
            },
          }),
          sidebarMenuAction({
            id: "toggle-project-pin",
            label: entry.meta.pinned ? t("project.unpin") : t("project.pin"),
            icon: <IconPin size={14} />,
            onSelect: () => toggleProjectPin(entry),
          }),
          sidebarMenuAction({
            id: "toggle-project-archive",
            label: archived
              ? t("project.restore", { defaultValue: "Restore project" })
              : t("project.archive", { defaultValue: "Archive project" }),
            icon: archived ? <IconArchiveRestore size={14} /> : <IconArchive size={14} />,
            onSelect: () => void archiveProject(entry),
          }),
          sidebarMenuSubmenu({
            id: "project-copy",
            label: t("chat.copy", { defaultValue: "Copy" }),
            icon: <IconCopy size={14} />,
            items: [
              sidebarMenuAction({
                id: "copy-project-name",
                label: t("project.copyName"),
                icon: <IconCopy size={14} />,
                onSelect: () => void copyTextToClipboard(entry.name),
              }),
              sidebarMenuAction({
                id: "copy-project-path",
                label: t("project.copyPath"),
                icon: <IconFolder size={14} />,
                onSelect: () => void copyTextToClipboard(entry.displayPath ?? entry.path),
              }),
            ],
          }),
          sidebarMenuSubmenu({
            id: "project-git",
            label: t("worktree.menu.group", { defaultValue: "Git" }),
            icon: <IconBranch size={14} />,
            items: projectIsolationItems,
          }),
          sidebarMenuSubmenu({
            id: "project-danger",
            label: t("nav.dangerZone", { defaultValue: "Danger zone" }),
            icon: <IconTrash size={14} />,
            items: [
              sidebarMenuAction({
                id: "delete-project",
                label: t("project.delete", { defaultValue: "Delete project" }),
                icon: <IconTrash size={14} />,
                danger: true,
                onSelect: () => requestDeleteProject(entry),
              }),
            ],
          }),
        ],
      };
    },
    [
      archiveProject,
      closeMenus,
      copyTextToClipboard,
      openProjectFolder,
      projectIsolationItems,
      requestDeleteProject,
      setEditProjectFor,
      t,
      toggleProjectPin,
    ],
  );

  const batchMenuContent = useCallback(
    (count: number): SidebarMenuPanelContent => ({
      label: t("nav.sessionActions", { defaultValue: "Session actions" }),
      hint: t("nav.batchSelectionHint", {
        defaultValue: "{{count}} sessions selected",
        count,
      }),
      items: [
        sidebarMenuAction({
          id: "batch-archive",
          label: t("nav.batchArchive", { defaultValue: "Archive {{count}} sessions", count }),
          icon: <IconArchive size={14} />,
          onSelect: () => void batchArchiveSessions(),
        }),
        sidebarMenuSubmenu({
          id: "batch-danger",
          label: t("nav.dangerZone", { defaultValue: "Danger zone" }),
          icon: <IconTrash size={14} />,
          items: [
            sidebarMenuAction({
              id: "batch-delete",
              label:
                armedDelete === "batch"
                  ? t("nav.batchDeleteConfirm", { defaultValue: "Delete {{count}} sessions?", count })
                  : t("nav.batchDelete", { defaultValue: "Delete {{count}} sessions", count }),
              icon: <IconTrash size={14} />,
              danger: true,
              armed: armedDelete === "batch",
              onSelect: () => {
                if (armedDelete !== "batch") {
                  setArmedDelete("batch");
                  return;
                }
                setArmedDelete(null);
                void batchDeleteSessions();
              },
            }),
          ],
        }),
      ],
    }),
    [armedDelete, batchArchiveSessions, batchDeleteSessions, setArmedDelete, t],
  );

  const sortMenuContent = useMemo(
    (): SidebarMenuPanelContent => ({
      label: t("nav.sortSessions", { defaultValue: "Sort sessions" }),
      items: [
        sidebarMenuGroup({
          id: "sort",
          label: t("nav.sortSessions", { defaultValue: "Sort sessions" }),
          options: (["recent", "oldest", "name", "created"] as const).map((value) => ({
            id: `sort-${value}`,
            label: menuSortLabel(value),
            selected: displaySessionSort === value,
            onSelect: () => setSort(value),
          })),
        }),
        sidebarMenuSection({
          id: "view",
          label: t("nav.viewOptions", { defaultValue: "View" }),
        }),
        sidebarMenuCheck({
          id: "toggle-show-archived",
          label: t("nav.showArchived", { defaultValue: "Show archived" }),
          checked: showArchived,
          onSelect: toggleShowArchived,
        }),
      ],
    }),
    [displaySessionSort, menuSortLabel, setSort, showArchived, t, toggleShowArchived],
  );

  if (!menuPosition || typeof document === "undefined") return null;
  const position = { top: menuPosition.top, left: menuPosition.left };

  if (sectionMenu) {
    const isSessions = sectionMenu === "sessions";
    return portalToBody(
      <SidebarMenuPanel
        menuRef={floatingMenuRef}
        firstItemRef={menuFirstItemRef}
        className="sidebar-section-menu"
        position={position}
        onKeyDown={onMenuKeyDown}
        content={{
          label: isSessions ? t("nav.newTemporarySession") : t("nav.newProject"),
          items: [
            sidebarMenuAction({
              id: isSessions ? "new-standalone-session" : "new-project",
              label: isSessions ? t("nav.newTemporarySession") : t("nav.newProject"),
              icon: isSessions ? <IconNewSession size={14} /> : <IconNewProject size={14} />,
              onSelect: () => {
                closeMenus(false);
                if (isSessions) void createSession({ projectPath: null });
                else void openProjectPicker();
              },
            }),
          ],
        }}
      />,
    );
  }
  if (sortOpen) {
    return portalToBody(
      <SidebarMenuPanel
        menuRef={floatingMenuRef}
        firstItemRef={menuFirstItemRef}
        className="sidebar-sort-menu"
        position={position}
        onKeyDown={onMenuKeyDown}
        content={sortMenuContent}
      />,
    );
  }
  if (menuSession) {
    return portalToBody(
      <SidebarMenuPanel
        menuRef={floatingMenuRef}
        firstItemRef={menuFirstItemRef}
        position={position}
        onKeyDown={onMenuKeyDown}
        content={
          batchSelected ? batchMenuContent(selectedIds.size) : sessionMenuContent(menuSession)
        }
      />,
    );
  }
  if (menuProject) {
    return portalToBody(
      <SidebarMenuPanel
        menuRef={floatingMenuRef}
        firstItemRef={menuFirstItemRef}
        position={position}
        onKeyDown={onMenuKeyDown}
        content={projectMenuContent(menuProject)}
      />,
    );
  }
  return null;
}
