import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, isAbsolute, join } from "node:path";

export const LOOM_RG_PATH_ENV = "LOOM_RG_PATH";

export type RipgrepSource = "env" | "bundled" | "system" | "none";

export type RipgrepResolution = {
  /** Resolved executable path, or null when no usable ripgrep binary exists. */
  path: string | null;
  source: RipgrepSource;
};

export type ResolveRipgrepOptions = {
  /** Explicit binary name/path override (strict: returns none if missing). */
  explicitBinary?: string;
  /** Environment dictionary override (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Override for resolving the bundled @vscode/ripgrep binary path. */
  getBundledPath?: () => string | null | undefined;
  /** Override for checking whether a candidate path is an executable file. */
  isExecutable?: (filePath: string) => boolean;
  /** Platform override (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Force disabling ripgrep fast path. */
  disableRipgrep?: boolean;
};

const DISABLE_SENTINELS = new Set(["0", "false", "none", "disabled", "off"]);

/**
 * Rewrite an Electron `app.asar` path to its unpacked sibling directory
 * without altering paths that are already unpacked.
 */
export function rewriteAsarPath(filePath: string): string {
  return filePath.replace(/([/\\])app\.asar([/\\])/g, "$1app.asar.unpacked$2");
}

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  if (!filePath) return false;
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getDefaultBundledRipgrepPath(platform: NodeJS.Platform): string | null {
  const require = createRequire(import.meta.url);
  const arch = process.env.npm_config_arch || process.arch;
  const binaryName = platform === "win32" ? "rg.exe" : "rg";
  const platformPkg = `@vscode/ripgrep-${platform}-${arch}`;

  try {
    const resolved = require.resolve(`${platformPkg}/bin/${binaryName}`);
    if (typeof resolved === "string" && resolved.length > 0) {
      return resolved;
    }
  } catch {
    // Fall through to package entry resolution (supports legacy @vscode/ripgrep layouts).
  }

  try {
    const pkg = require("@vscode/ripgrep") as { rgPath?: unknown };
    if (typeof pkg.rgPath === "string" && pkg.rgPath.length > 0) {
      return pkg.rgPath;
    }
  } catch {
    // @vscode/ripgrep not installed or missing binary for this platform.
  }

  return null;
}

function findInPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
  isExecutable: (filePath: string) => boolean,
  platform: NodeJS.Platform,
): string | null {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) return null;
  const pathSep = platform === "win32" ? ";" : delimiter;
  for (const rawDir of rawPath.split(pathSep)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = join(dir, binaryName);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the ripgrep executable in priority order:
 * 1. Explicit `LOOM_RG_PATH` environment override (empty or disable sentinel disables rg)
 * 2. Bundled `@vscode/ripgrep` binary (with `app.asar` -> `app.asar.unpacked` rewrite)
 * 3. System `rg` in `PATH`
 * 4. `null` (caller falls back gracefully to Node async search)
 */
export function resolveRipgrepBinary(options: ResolveRipgrepOptions = {}): RipgrepResolution {
  if (options.disableRipgrep) return { path: null, source: "none" };

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? ((filePath: string) => defaultIsExecutable(filePath, platform));
  const getBundledPath = options.getBundledPath ?? (() => getDefaultBundledRipgrepPath(platform));

  if (options.explicitBinary !== undefined) {
    const trimmed = options.explicitBinary.trim();
    if (!trimmed || DISABLE_SENTINELS.has(trimmed.toLowerCase())) {
      return { path: null, source: "none" };
    }
    const candidate = rewriteAsarPath(trimmed);
    if (isAbsolute(candidate) || candidate.includes("/") || candidate.includes("\\")) {
      return isExecutable(candidate) ? { path: candidate, source: "env" } : { path: null, source: "none" };
    }
    const found = findInPath(candidate, env, isExecutable, platform);
    return found ? { path: found, source: "env" } : { path: null, source: "none" };
  }

  const rawEnv = env[LOOM_RG_PATH_ENV];
  if (typeof rawEnv === "string") {
    const trimmed = rawEnv.trim();
    if (!trimmed || DISABLE_SENTINELS.has(trimmed.toLowerCase())) {
      return { path: null, source: "none" };
    }
    const rewritten = rewriteAsarPath(trimmed);
    if (isExecutable(rewritten)) {
      return { path: rewritten, source: "env" };
    }
  }

  const bundledRaw = getBundledPath();
  if (typeof bundledRaw === "string" && bundledRaw.trim().length > 0) {
    const bundled = rewriteAsarPath(bundledRaw.trim());
    if (isExecutable(bundled)) {
      return { path: bundled, source: "bundled" };
    }
  }

  const binaryName = platform === "win32" ? "rg.exe" : "rg";
  const systemPath = findInPath(binaryName, env, isExecutable, platform);
  if (systemPath) {
    return { path: systemPath, source: "system" };
  }

  return { path: null, source: "none" };
}
