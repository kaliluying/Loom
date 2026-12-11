import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_VISIBLE_PROJECT_SESSION_COUNT,
  getVisibleProjectSessions,
  groupedProjectWorkerIds,
  groupProjectWorkers,
  updateProjectSessionExpansion,
} from "../src/lib/sidebar-project-sessions.ts";

test("project sessions group collaborating workers under their parent", () => {
  const parent = { id: "parent", title: "Parent" };
  const child = { id: "child", title: "Worker", createdBySessionId: "parent" };
  const independent = { id: "independent", title: "Independent" };
  const grouped = groupProjectWorkers([parent, child, independent]);
  assert.deepEqual(grouped.parents, [parent, independent]);
  assert.deepEqual(grouped.workers.get("parent"), [child]);
});

test("collapsed worker rows are excluded from sidebar selection ranges but pinned workers remain visible", () => {
  const grouped = groupedProjectWorkerIds([
    { sessions: [
      { id: "parent" },
      { id: "worker", createdBySessionId: "parent" },
      { id: "other" },
    ] },
  ], new Set());
  assert.deepEqual([...grouped], ["worker"]);
  assert.deepEqual([...groupedProjectWorkerIds([
    { sessions: [{ id: "parent" }, { id: "worker", createdBySessionId: "parent" }] },
  ], new Set(["worker"]))], []);
});

test("unknown or deleted parents do not hide collaborating sessions", () => {
  const orphan = { id: "orphan", title: "Worker", createdBySessionId: "deleted" };
  assert.deepEqual(groupProjectWorkers([orphan]), { parents: [orphan], workers: new Map() });
});

test("loading more project sessions resets to the initial page after collapse", () => {
  const projectKey = "/work/demo";
  const otherProjectKey = "/work/other";
  const sessions = Array.from({ length: 12 }, (_, index) => `session-${index + 1}`);
  let expandedByProject = {};

  const initialPage = getVisibleProjectSessions(
    sessions,
    expandedByProject[projectKey] ?? false,
  );
  assert.deepEqual(initialPage.visibleSessions, sessions.slice(0, 10));
  assert.equal(initialPage.hiddenCount, 2);

  expandedByProject = updateProjectSessionExpansion(
    expandedByProject,
    projectKey,
    true,
  );
  expandedByProject = updateProjectSessionExpansion(
    expandedByProject,
    otherProjectKey,
    true,
  );
  const loadedPage = getVisibleProjectSessions(
    sessions,
    expandedByProject[projectKey] ?? false,
  );
  assert.deepEqual(loadedPage.visibleSessions, sessions);
  assert.equal(loadedPage.hiddenCount, 0);

  expandedByProject = updateProjectSessionExpansion(
    expandedByProject,
    projectKey,
    false,
  );
  assert.equal(expandedByProject[projectKey], undefined);
  assert.equal(expandedByProject[otherProjectKey], true);

  const reopenedPage = getVisibleProjectSessions(
    sessions,
    expandedByProject[projectKey] ?? false,
  );
  assert.deepEqual(reopenedPage.visibleSessions, sessions.slice(0, 10));
  assert.equal(
    reopenedPage.hiddenCount,
    sessions.length - DEFAULT_VISIBLE_PROJECT_SESSION_COUNT,
  );
});
