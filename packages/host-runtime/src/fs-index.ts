import {
  fuzzyMatchPath,
  selectBestMatches,
  type FsIndexEntry,
  type FsIndexResult,
} from "@loom/shared";
import {
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_INDEX_TTL_MS,
  DEFAULT_MAX_GIT_BUFFER_BYTES,
  createWorkspaceFileIndexCache,
  gitListFiles,
  walkWorkspaceEntriesAsync,
} from "./workspace-file-index-engine.js";
import { isIgnoredName } from "./workspace-files.js";

/**
 * Workspace file index for the composer "@" menu (D124, ADR 0024).
 *
 * Served from the main process like the files tab (ADR 0019): user-driven
 * browsing must not round-trip agent tools or permission prompts. The index
 * prefers `git ls-files` for exact gitignore semantics and falls back to a
 * bounded walk over the panel's ignore set. The renderer fuzzy-filters the
 * snapshot itself; when the snapshot is truncated, a query is also answered
 * here from the full listing (D669).
 */

export const FS_INDEX_MAX_ENTRIES = 8000;
/** Most entries a query searches when the snapshot is truncated. */
const FS_SEARCH_MAX_ENTRIES = 200_000;
/** The composer menu shows at most this many file rows. */
const FS_SEARCH_MAX_RESULTS = 50;
/** `fuzzyMatchPath` lowercases the query once per entry. */
const FS_SEARCH_MAX_QUERY = 256;
const SEARCH_WALK_TIMEOUT_MS = 2000;

/** Shallow-first entries; `complete` is false when a cap or timeout cut them short. */
type Listing = { entries: FsIndexEntry[]; complete: boolean };
type CacheSlot = {
  index: FsIndexResult;
  listing: Listing;
  /** The listing came from the snapshot-sized walk, so a query may deepen it. */
  walked: boolean;
  deeper?: Promise<Listing>;
};

const indexCache = createWorkspaceFileIndexCache<CacheSlot>({
  ttlMs: DEFAULT_INDEX_TTL_MS,
});

/** Drop cached index entries (and active watcher) for a root, or all roots when omitted. */
export function invalidateWorkspaceFileIndex(root?: string): void {
  indexCache.invalidate(root);
}

function hasIgnoredSegment(path: string): boolean {
  for (const segment of path.split("/")) {
    if (isIgnoredName(segment)) return true;
  }
  return false;
}

function dirsFromFilePaths(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    let at = file.indexOf("/");
    while (at > 0) {
      dirs.add(file.slice(0, at));
      at = file.indexOf("/", at + 1);
    }
  }
  return [...dirs];
}

function depth(path: string): number {
  let count = 0;
  for (const ch of path) if (ch === "/") count += 1;
  return count;
}

/** Shallow entries first so truncation keeps the top-level tree visible. */
function compareEntries(a: FsIndexEntry, b: FsIndexEntry): number {
  const depthDelta = depth(a.path) - depth(b.path);
  if (depthDelta !== 0) return depthDelta;
  return a.path.localeCompare(b.path);
}

function toListing(files: string[], dirs: string[], complete: boolean): Listing {
  const entries: FsIndexEntry[] = [
    ...dirs.map((path): FsIndexEntry => ({ path, kind: "dir" })),
    ...files.map((path): FsIndexEntry => ({ path, kind: "file" })),
  ].sort(compareEntries);
  if (entries.length > FS_SEARCH_MAX_ENTRIES) {
    return { entries: entries.slice(0, FS_SEARCH_MAX_ENTRIES), complete: false };
  }
  return { entries, complete };
}

async function walkListing(root: string, budget: number, deadline?: number): Promise<Listing> {
  const walked = await walkWorkspaceEntriesAsync({
    root,
    budget,
    deadline,
    onDirectory: (name) => !isIgnoredName(name),
    onFile: (name) => !isIgnoredName(name),
  });
  return toListing(walked.files, walked.dirs, !walked.exhausted);
}

async function buildSlot(root: string): Promise<CacheSlot> {
  const viaGit = await gitListFiles(root, {
    timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
    maxBufferBytes: DEFAULT_MAX_GIT_BUFFER_BYTES,
  });
  let listing: Listing;
  if (viaGit) {
    // -o lists untracked-but-not-ignored files; repos without a .gitignore
    // would still surface build output, so the panel ignore set applies too.
    const files = viaGit.filter((p) => !hasIgnoredSegment(p));
    listing = toListing(files, dirsFromFilePaths(files), true);
  } else {
    listing = await walkListing(root, FS_INDEX_MAX_ENTRIES + 1);
  }
  const { entries, complete } = listing;
  const index =
    entries.length > FS_INDEX_MAX_ENTRIES
      ? { entries: entries.slice(0, FS_INDEX_MAX_ENTRIES), truncated: true }
      : { entries, truncated: !complete };
  return { index, listing, walked: !viaGit };
}

function slotFor(root: string): Promise<CacheSlot> {
  return indexCache.getOrBuild(root, root, () => buildSlot(root));
}

export async function getWorkspaceFileIndex(root: string): Promise<FsIndexResult> {
  return (await slotFor(root)).index;
}

/**
 * The best `limit` entries for an "@" query over the whole listing, ranked
 * like the renderer ranks the snapshot. A truncated snapshot keeps the
 * shallowest entries, so deep files of a large tree can only be found here
 * (#1781). A listing from the snapshot-sized walk is deepened once per slot.
 */
export async function searchWorkspaceFiles(
  root: string,
  query: string,
  limit = FS_SEARCH_MAX_RESULTS,
): Promise<FsIndexResult> {
  const needle = query.trim().slice(0, FS_SEARCH_MAX_QUERY);
  if (!needle) return { entries: [], truncated: false };
  const slot = await slotFor(root);
  const listing =
    slot.walked && !slot.listing.complete
      ? await (slot.deeper ??= walkListing(
          root,
          FS_SEARCH_MAX_ENTRIES,
          Date.now() + SEARCH_WALK_TIMEOUT_MS,
        ))
      : slot.listing;
  const best = selectBestMatches(matchEntries(listing.entries, needle), limit, (hit) => ({
    score: hit.score,
    text: hit.entry.path,
  }));
  return { entries: best.map((hit) => hit.entry), truncated: !listing.complete };
}

function* matchEntries(
  entries: FsIndexEntry[],
  query: string,
): Generator<{ entry: FsIndexEntry; score: number }> {
  for (const entry of entries) {
    const match = fuzzyMatchPath(query, entry.path, entry.kind);
    if (match) yield { entry, score: match.score };
  }
}
