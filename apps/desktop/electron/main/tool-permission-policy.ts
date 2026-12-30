/**
 * Which tool calls a permission mode lets through without a card. The table is
 * the one in `docs/spec/03-runtime/03-tools-and-permissions.md` § Permission
 * Modes: low-risk tools never ask, `auto` allows everything, `accept-edits`
 * allows only file edits. Denials the host owns (Plan mode, outside the
 * project root) are unaffected: this only decides whether to ask the user.
 */
export function autoAllowsTool(toolName: string, mode: string): boolean {
  if (toolName === "ComputerGrant") return false;
  if (
    toolName === "Read" ||
    toolName === "Glob" ||
    toolName === "Grep" ||
    toolName === "RepoMap" ||
    toolName === "SymbolSearch" ||
    toolName === "ComputerPermissions" ||
    toolName === "ComputerListApps" ||
    toolName === "ComputerAppState"
  ) return true;
  if (mode === "auto") return true;
  return mode === "accept-edits" && (toolName === "Write" || toolName === "Edit");
}

/**
 * The session's effective mode: the composer chip's override, then the stored
 * session column, then the global default, then `ask`.
 */
export function resolvePermissionMode(input: {
  sessionMetaPermissionMode?: unknown;
  sessionPermissionMode?: unknown;
  globalDefault?: unknown;
}): string {
  const explicit = (value: unknown): string | null =>
    typeof value === "string" && value && value !== "inherit" ? value : null;
  return (
    explicit(input.sessionMetaPermissionMode) ??
    explicit(input.sessionPermissionMode) ??
    explicit(input.globalDefault) ??
    "ask"
  );
}
