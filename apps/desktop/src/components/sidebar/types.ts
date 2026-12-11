import type { SessionSummary } from "@loom/shared";
import { projectName as projectNameFromPath } from "../../lib/session-projects";
import type { ProjectMeta } from "../../lib/sidebar-preferences";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";

/** Private MIME so a sidebar session drag is never mistaken for an OS file drop. */
export const SESSION_DRAG_MIME = "application/x-loom-session";

export type ProjectEntry = {
  path: string;
  displayPath?: string;
  key: string;
  name: string;
  sessions: SessionSummary[];
  open: boolean;
  active: boolean;
  meta: ProjectMeta;
  /** Best-effort git branch from the project workspace, if known. */
  branch?: string;
};

export type SidebarMenuPosition = {
  top: number;
  left: number;
  anchorTop: number;
  anchorBottom: number;
};

export function projectName(path: string, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim();
  return projectNameFromPath(path);
}

export function projectMetaFor(
  path: string,
  projectMeta: Record<string, ProjectMeta>,
): ProjectMeta {
  return projectMeta[normalizeProjectPath(path) || path] ?? projectMeta[path] ?? {};
}

export function projectDomId(path: string): string {
  let hash = 2166136261;
  for (let index = 0; index < path.length; index += 1) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `sidebar-project-${(hash >>> 0).toString(36)}`;
}
