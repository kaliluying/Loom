import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createWorkspaceFileIndexCache,
  disposeAllWorkspaceFileIndexes,
  getActiveWorkspaceWatcherCount,
} from "./workspace-file-index-engine.js";

const temps: string[] = [];

afterEach(async () => {
  disposeAllWorkspaceFileIndexes();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("shares a single fs.watch handle across multiple cache namespaces for the same root", async () => {
  const root = await mkdtemp(join(tmpdir(), "loom-shared-watcher-"));
  temps.push(root);

  const cacheA = createWorkspaceFileIndexCache<string[]>({
    matchesRoot: (key, r) => key === `a:${r}`,
  });
  const cacheB = createWorkspaceFileIndexCache<string[]>({
    matchesRoot: (key, r) => key === `b:${r}`,
  });

  const before = getActiveWorkspaceWatcherCount();
  await cacheA.getOrBuild(`a:${root}`, root, async () => ["one.ts"]);
  await cacheB.getOrBuild(`b:${root}`, root, async () => ["two.ts"]);

  expect(getActiveWorkspaceWatcherCount()).toBe(before + 1);

  cacheA.invalidate(root);
  // cacheB is still subscribed to root, so the watcher remains open.
  expect(getActiveWorkspaceWatcherCount()).toBe(before + 1);

  cacheB.invalidate(root);
  // Once the last subscriber detaches, the shared watcher is closed.
  expect(getActiveWorkspaceWatcherCount()).toBe(before);
});

it("drops stale in-flight build results when invalidated mid-flight", async () => {
  const root = await mkdtemp(join(tmpdir(), "loom-stale-gen-"));
  temps.push(root);

  const cache = createWorkspaceFileIndexCache<string>();
  let resolveFirst!: (value: string) => void;
  const firstPromise = cache.getOrBuild(
    root,
    root,
    () =>
      new Promise<string>((resolve) => {
        resolveFirst = resolve;
      }),
  );

  cache.invalidate(root);
  resolveFirst("stale");
  await firstPromise;

  const fresh = await cache.getOrBuild(root, root, async () => "fresh");
  expect(fresh).toBe("fresh");
});

it("keeps a shared in-flight build alive when one caller aborts", async () => {
  const root = await mkdtemp(join(tmpdir(), "loom-abort-race-"));
  temps.push(root);

  const cache = createWorkspaceFileIndexCache<string>();
  let resolveBuild!: (value: string) => void;
  const buildPromise = new Promise<string>((resolve) => {
    resolveBuild = resolve;
  });

  const controller = new AbortController();
  const abortedCaller = cache.getOrBuild(root, root, () => buildPromise, {
    signal: controller.signal,
    onAbort: () => new Error("CALLER_ABORTED"),
  });
  const survivingCaller = cache.getOrBuild(root, root, () => buildPromise);

  controller.abort();
  await expect(abortedCaller).rejects.toThrow("CALLER_ABORTED");

  resolveBuild("completed");
  await expect(survivingCaller).resolves.toBe("completed");
});
