/**
 * Which tools are core, mutating, or path-scoped.
 * The runtime reads these sets; it does not define them.
 */
import type { ProjectInstructions } from "./project-instructions.js";
import { SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import { CODEMODE_TOOL_NAME } from "./codemode-tool.js";
import { COMPUTER_USE_OBSERVE_TOOLS } from "@loom/shared";

export const ASK_TOOL_NAME = "asktool";
/** Path-scoped rules are best-effort and must not stall a file tool turn. */
export const PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS = 2_000;
export const PATH_SCOPED_INSTRUCTION_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "BrowserPreview",
]);
/** Tools whose `path` argument is rewritten, and which therefore must not run
 * concurrently against the same file (see `PathMutex`). */
export const PATH_MUTATING_TOOLS = new Set(["Write", "Edit"]);
export const CHAT_CORE_TOOL_NAMES = new Set(["Read", "Glob", "Grep", "RepoMap", "SymbolSearch", ASK_TOOL_NAME, CODEMODE_TOOL_NAME]);
export const AGENT_CORE_TOOL_NAMES = new Set([
  "Read",
  "Glob",
  "Grep",
  "RepoMap",
  "SymbolSearch",
  "Write",
  "Edit",
  "Bash",
  ASK_TOOL_NAME,
  CODEMODE_TOOL_NAME,
  // The slash menu answers a user-invoked `/skill:<skill-id>` with an instruction to
  // call `Skill { id }` on the first turn (ADR 0219), and a capability the
  // model has to go looking for is one it will not use. Registration keeps its
  // own gate: the tool only exists when the catalog is non-empty.
  SKILL_TOOL_NAME,
  ...COMPUTER_USE_OBSERVE_TOOLS,
]);
export const MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES = 64;
export const MAX_TOOL_SEARCH_RESULT_NAMES = 24;


export type ToolCatalogEntry = {
  name: string;
  description: string;
};

export type PathInstructionResolution = {
  instructions?: ProjectInstructions;
  fallback: boolean;
};

export function pathInstructionScope(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) || "/" : ".";
}

