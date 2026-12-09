import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Cheap pre-check before dynamically importing the Pi coding-agent SDK.
 * Mirrors the default/configured directories `NativePiSessionService.list()`
 * inspects so an empty environment does not pay SDK cold-load cost on boot.
 */
export function hasNativePiSessionCandidates(
  projectPaths: readonly string[],
  homeDir = homedir(),
): boolean {
  const agentDir = join(homeDir, ".pi", "agent");
  if (existsSync(join(agentDir, "sessions"))) return true;
  if (existsSync(join(agentDir, "settings.json"))) return true;
  for (const projectPath of projectPaths) {
    if (projectPath && existsSync(join(projectPath, ".pi", "settings.json"))) {
      return true;
    }
  }
  return false;
}
