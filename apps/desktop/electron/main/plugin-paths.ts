import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_WINDOW_CORNER_RADIUS,
  THEME_ASSET_MAX_BYTES,
  WINDOW_BACKGROUND_COLOR_PATTERN,
  busTopicAllowed,
  isDeniedFsPath,
  isFsPathInScope,
  matchFsGlob,
  resolveFsAccess,
  validateManifest,
  isExternalThemeAssetPath,
  isValidBusTopic,
  normalizeThemeAssetPath,
  type PluginFsPolicy,
  type PluginFsRule,
  type PluginManifest,
} from "@loom/plugin-sdk";
import {
  resolveAbsoluteThemeAssetPath,
  resolvePackageThemeAssetPath,
} from "./plugin-theme-assets.js";

/**
 * Where a plugin's code and assets may reach on disk.
 *
 * A plugin declares a filesystem scope, contributes theme assets, and asks for
 * a window background. Containment, theme resolution, and the derived state
 * keys are all pure functions of those declarations, so they live here instead
 * of inside the runtime that enforces them.
 */

export const THEME_LOCAL_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const THEME_VARIABLES_SETTINGS_KEY = "__pi_themeVariables";

/** Key for the per-service supervision map. */
export function serviceStateKey(pluginId: string, serviceId: string): string {
  return `${pluginId}:${serviceId}`;
}

/**
 * A runtime subscription is allowed when the manifest declared exactly that
 * pattern, or declared a wider one that covers it — narrowing `a.*` down to
 * `a.b` at runtime is fine, widening is not.
 */
export function busSubscribeAllowed(declared: string[] | undefined, pattern: string): boolean {
  if (!declared?.length) return false;
  if (declared.includes(pattern)) return true;
  return isValidBusTopic(pattern) && busTopicAllowed(declared, pattern);
}

/**
 * Permissions and file scope a plugin directory currently declares, with legacy
 * fs names already folded in so a hot reload compares like with like. Throws on
 * a manifest that is missing or unparseable, which is what a reload wants:
 * nothing is granted against a manifest nobody can read.
 */
export function readDeclaredAccess(pluginPath: string): {
  permissions: string[];
  fs: PluginFsPolicy;
} {
  const manifestPath = join(pluginPath, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("PLUGIN_INVALID: manifest.json missing");
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    permissions?: unknown;
    fs?: unknown;
  };
  const declared = Array.isArray(raw.permissions)
    ? raw.permissions.filter((entry): entry is string => typeof entry === "string")
    : [];
  const access = resolveFsAccess({ permissions: declared, fs: raw.fs });
  return { permissions: access.permissions, fs: access.policy };
}

/**
 * Scope a reload adds beyond what was approved. Patterns are compared as
 * written: narrowing a scope is always fine, and a widened one has to go back
 * through review rather than being reasoned about, because deciding whether one
 * glob covers another is not something to guess at behind the gateway.
 */
export function widenedFsScope(ceiling: PluginFsPolicy, next: PluginFsPolicy): string[] {
  const added: string[] = [];
  for (const mode of ["read", "write", "delete"] as const) {
    const before = ceiling[mode];
    const after = next[mode];
    if (!after) continue;
    if (!before) {
      added.push(`fs.${mode}`);
      continue;
    }
    if (after.root !== before.root) added.push(`fs.${mode}.root=${after.root}`);
    if (after.own && !before.own) added.push(`fs.${mode}.own`);
    for (const pattern of after.scope) {
      if (!before.scope.includes(pattern)) added.push(`fs.${mode}.scope=${pattern}`);
    }
  }
  return added;
}

/**
 * Manifest and folded access a development plugin directory declares right now,
 * for the permission review that has to happen before it is loaded. The same
 * read a reload performs, plus the identity the review UI needs to name it
 * before its first load.
 */
export function readDevPluginDeclaration(pluginPath: string): {
  manifest: PluginManifest;
  permissions: string[];
  fs: PluginFsPolicy;
} {
  const manifestPath = join(pluginPath, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("PLUGIN_INVALID: manifest.json missing");
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  const validated = validateManifest(raw);
  if (!validated.ok || !validated.manifest) {
    throw new Error(`PLUGIN_INVALID: ${validated.error}`);
  }
  const access = readDeclaredAccess(pluginPath);
  return { manifest: validated.manifest, permissions: access.permissions, fs: access.fs };
}

/**
 * `realpath` with the input as its own fallback, for a path that may not exist
 * yet. Containment is decided by the host-runtime workspace-files checks; this only exists so the
 * relative path we compare scopes against is expressed in the same terms.
 */
export function realpathOrSelf(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

/**
 * Canonicalize symlinks even when the leaf entry does not exist yet so
 * symlinked parent directories cannot disguise an out-of-root path.
 */
function resolveSymlinksBestEffort(targetPath: string): string {
  const resolved = resolve(targetPath);
  const pendingSegments: string[] = [];
  let probe = resolved;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return resolved;
    pendingSegments.push(basename(probe));
    probe = parent;
  }
  let realBase: string;
  try {
    realBase = realpathSync(probe);
  } catch {
    return resolved;
  }
  return pendingSegments.length
    ? join(realBase, ...pendingSegments.reverse())
    : realBase;
}

/**
 * Resolve a plugin-relative path, or null when it would leave the plugin
 * directory. Manifest validation already rejects `..`, so this is defense in
 * depth against symlinked or oddly-cased contributions.
 */
export function resolveInsidePlugin(pluginPath: string, relative: string): string | null {
  const lexicalRoot = resolve(pluginPath);
  const lexicalTarget = resolve(lexicalRoot, relative);
  const lexicalPrefix = lexicalRoot.endsWith(sep) ? lexicalRoot : lexicalRoot + sep;
  if (lexicalTarget === lexicalRoot || !lexicalTarget.startsWith(lexicalPrefix)) return null;

  const realRoot = resolveSymlinksBestEffort(lexicalRoot);
  const realTarget = resolveSymlinksBestEffort(lexicalTarget);
  const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  if (realTarget === realRoot || !realTarget.startsWith(realPrefix)) return null;

  return lexicalTarget;
}

/** Resolve `target` when its realpath stays strictly inside `base` (or equals it if `allowRoot`). */
export function resolveInsideBase(base: string, target: string, allowRoot = false): string | null {
  const basePrefix = base.endsWith(sep) ? base : base + sep;
  const resolved = realpathOrSelf(target);
  if (resolved === base) return allowRoot ? resolved : null;
  return resolved.startsWith(basePrefix) ? resolved : null;
}

/** Walk a workspace/root directory tree with symlink loop protection and protected/scope filtering. */
export function walkPluginGlob(options: {
  root: string;
  pattern: string;
  rule: PluginFsRule;
  skipDirs: ReadonlySet<string>;
  maxMatches: number;
  isProtectedPath: (target: string) => boolean;
}): string[] {
  const base = realpathOrSelf(options.root);
  const visitedDirs = new Set<string>();
  const matches: string[] = [];
  const visit = (dir: string, rel = "") => {
    if (matches.length >= options.maxMatches) return;
    const realDir = resolveInsideBase(base, dir, true);
    if (!realDir || visitedDirs.has(realDir) || options.isProtectedPath(realDir)) return;
    visitedDirs.add(realDir);
    let entries: string[] = [];
    try {
      entries = readdirSync(realDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= options.maxMatches) return;
      const nextRel = rel ? `${rel}/${entry}` : entry;
      const resolvedChild = resolveInsideBase(base, join(realDir, entry));
      if (!resolvedChild || options.isProtectedPath(resolvedChild)) continue;
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(resolvedChild);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (options.skipDirs.has(entry)) continue;
        visit(resolvedChild, nextRel);
        continue;
      }
      if (!matchFsGlob(nextRel, options.pattern) || isDeniedFsPath(nextRel)) continue;
      if (options.rule.root !== "userSelected" && !isFsPathInScope(nextRel, options.rule.scope)) {
        continue;
      }
      matches.push(nextRel);
    }
  };
  visit(base);
  return matches;
}

/**
 * Return true when a `file:` URL points inside `pluginRootPath` after symlink
 * resolution. DevTools, malformed URLs, and arbitrary filesystem paths return false.
 */
export function isFileUrlInsidePluginRoot(rawUrl: string | undefined, pluginRootPath: string): boolean {
  if (!rawUrl || !pluginRootPath) return false;
  let targetPath: string;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "file:") return false;
    targetPath = resolveSymlinksBestEffort(fileURLToPath(parsed));
  } catch {
    return false;
  }
  const root = resolveSymlinksBestEffort(pluginRootPath);
  const prefix = root.endsWith(sep) ? root : root + sep;
  return targetPath === root || targetPath.startsWith(prefix);
}

/**
 * Resolve one theme's declared assets to files inside the plugin package.
 *
 * Package-relative assets are canonicalized after the plugin's `onLoad` hook
 * and rechecked by `resolveThemeAsset` before every host-scheme read. Absolute
 * assets retain their existing behavior.
 */
export function resolveThemeAssets(
  pluginPath: string,
  declared: readonly string[],
): { files: Map<string, string>; dropped: number } {
  const files = new Map<string, string>();
  if (!declared.length) return { files, dropped: 0 };
  let total = 0;
  let dropped = 0;
  for (const asset of declared) {
    const normalized = normalizeThemeAssetPath(asset);
    if (!normalized || normalized.split("/").some((segment) => segment.toLowerCase() === "node_modules")) {
      dropped += 1;
      continue;
    }
    const absolute = isExternalThemeAssetPath(normalized)
      ? resolveAbsoluteThemeAssetPath(normalized)
      : resolvePackageThemeAssetPath(pluginPath, normalized);
    if (!absolute || !existsSync(absolute)) {
      dropped += 1;
      continue;
    }
    try {
      total += statSync(absolute).size;
    } catch {
      dropped += 1;
      continue;
    }
    files.set(normalized, absolute);
  }
  if (total > THEME_ASSET_MAX_BYTES) return { files: new Map(), dropped: declared.length };
  return { files, dropped };
}

/**
 * Read `contributes.windowAppearance`.
 *
 * Only the two palette slots the host honours survive; the shape is the
 * manifest validator's job, and anything that slips past it is dropped here
 * rather than handed to `setBackgroundColor`.
 */
export function resolveWindowBackground(
  value: unknown,
): { light?: string; dark?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const backgroundColor = (value as { backgroundColor?: unknown }).backgroundColor;
  if (!backgroundColor || typeof backgroundColor !== "object") return undefined;
  const result: { light?: string; dark?: string } = {};
  for (const key of ["light", "dark"] as const) {
    const color = (backgroundColor as Record<string, unknown>)[key];
    if (typeof color === "string" && WINDOW_BACKGROUND_COLOR_PATTERN.test(color)) {
      result[key] = color;
    }
  }
  return result.light || result.dark ? result : undefined;
}

export function resolveWindowCornerRadius(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const radius = (value as { cornerRadius?: unknown }).cornerRadius;
  return typeof radius === "number" && Number.isInteger(radius) &&
    radius >= 0 && radius <= MAX_WINDOW_CORNER_RADIUS
    ? radius
    : undefined;
}
