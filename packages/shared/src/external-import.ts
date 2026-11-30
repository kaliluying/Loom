import type { McpServerRecord, UserSkillRecord } from "./types/capabilities.js";

export type ExternalSkillSourceKind =
  | "claude-user"
  | "claude-project"
  | "pi-user"
  | "pi-project";

export interface ExternalSkillCandidate {
  source: ExternalSkillSourceKind;
  sourcePath: string;
  rootDir?: string;
  shape: "file" | "dir";
  id: string;
  name: string;
  description: string;
  bytes: number;
  warnings: string[];
}

export interface ExternalSkillSourceReport {
  kind: ExternalSkillSourceKind | "error";
  path: string;
  exists: boolean;
  error?: string;
  count: number;
}

export interface ExternalSkillScanResult {
  candidates: ExternalSkillCandidate[];
  sources: ExternalSkillSourceReport[];
}

export interface ExternalSkillImportItem {
  source: ExternalSkillSourceKind;
  sourcePath: string;
  shape: "file" | "dir";
  rootDir?: string;
  id: string;
  name: string;
  description?: string;
}

export interface ExternalSkillImportPayload {
  level: "global" | "project";
  projectPath?: string;
  mode?: "copy" | "link";
  items: ExternalSkillImportItem[];
}

export interface ExternalSkillImportRunResult {
  imported: Array<{ item: ExternalSkillImportItem; skill: UserSkillRecord }>;
  skipped: Array<{ item: ExternalSkillImportItem; reason: string }>;
  failed: Array<{ item: ExternalSkillImportItem; error: string }>;
}

export type ExternalMcpSourceKind =
  | "claude-desktop"
  | "claude-code"
  | "cursor-global"
  | "cursor-project"
  | "codex"
  | "opencode"
  | "chatgpt-desktop";

export interface ExternalMcpCandidate {
  source: ExternalMcpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  warnings: string[];
}

export interface ExternalMcpSourceReport {
  kind: ExternalMcpSourceKind | "error";
  path: string;
  exists: boolean;
  error?: string;
  count: number;
}

export interface ExternalMcpScanResult {
  candidates: ExternalMcpCandidate[];
  sources: ExternalMcpSourceReport[];
}

export interface ExternalMcpImportItem {
  source: ExternalMcpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface ExternalMcpImportPayload {
  /** Defaults to global for existing callers. */
  level?: "global" | "project";
  projectPath?: string;
  items: ExternalMcpImportItem[];
}

export interface ExternalMcpImportRunResult {
  imported: Array<{ item: ExternalMcpImportItem; server: McpServerRecord }>;
  skipped: Array<{ item: ExternalMcpImportItem; reason: string }>;
  failed: Array<{ item: ExternalMcpImportItem; error: string }>;
}
