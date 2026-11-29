/** Delegate worktree settlement notes and isolated-session rules (ADR 0329). */

/** Python Host's `worktree.delegate.settle` result (ADR 0329). */
export type DelegateWorktreeSettlement =
  | { result: "none" }
  | { result: "noChanges" }
  | { result: "merged"; commits: number }
  | { result: "conflict"; files: string[] }
  | { result: "notMerged"; reason: string }
  | { result: "kept" };

/** The line appended to a delegate's report about its worktree. */
export function delegateWorktreeNote(settlement: DelegateWorktreeSettlement, resume: string): string {
  switch (settlement.result) {
    case "merged":
      return `Isolated worktree: merged ${settlement.commits} commit(s) into the session workspace.`;
    case "noChanges":
      return "Isolated worktree: no file changes; the worktree was removed.";
    case "conflict":
      return `Isolated worktree: NOT merged. These files conflict with the session workspace: ${settlement.files.join(", ")}. Continue with ${resume} to resolve them in the subagent's worktree; the merge is retried when it ends.`;
    case "notMerged":
      return `Isolated worktree: not merged yet (${settlement.reason}). Continue with ${resume} to retry.`;
    case "kept":
      return `Isolated worktree: the run did not complete, so its changes were kept unmerged. Continue with ${resume} to finish them.`;
    default:
      return "";
  }
}

/**
 * System-prompt rules for an isolated session (ADR 0329): the workspace is a
 * separate git worktree that the user merges from the app.
 */
export function isolatedWorkspaceGuidance(): string {
  return [
    "Isolated session: the advertised workspace is a separate git worktree on its own branch; the user's main project checkout is outside it.",
    "Edit, build, and test only inside this workspace and never change files in the main checkout.",
    "The worktree is a fresh checkout, so install dependencies first when a build or test needs them.",
    "Start dev servers only on the 10 ports beginning at the PI_PORT environment variable.",
    "Do not switch branches, rebase, or reset in this worktree; the user merges its branch into the project from the app.",
    "To resolve a merge conflict here, remove the conflict markers from text files, and stage binary or deleted files with git add or git rm.",
    "MCP tools act on the main project, not on this workspace.",
    "Subagents that can Write or Edit work in their own worktrees and are merged back when they finish; their report states the merge result.",
  ].join(" ");
}
