import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PythonHostClient } from "../../apps/desktop/electron/main/python-host-client.ts";
import {
  resolveHostLauncher,
  type HostLauncher,
} from "./host-control-launcher.mts";

export type HostControlParityResult = {
  launcher: string;
  settings: Record<string, unknown>;
  state: unknown;
  sessionSearchCount: number;
  providerCount: number;
  credentialCount: number;
  projectGroupCount: number;
  recoveredInflight: number;
  typedRpcParity: {
    networkStatus: number;
    browserAdmitted: boolean;
    pluginAdmitted: boolean;
    notificationStreamOpened: boolean;
  };
  desktopRpcParity: {
    projectMemory: boolean;
    scheduledImport: number;
    sessionCompat: boolean;
    collaboration: boolean;
    worktree: boolean;
  };
};

async function openAndCancelNotificationStream(client: PythonHostClient): Promise<boolean> {
  const stream = client.subscribeNotifications();
  await new Promise<void>((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => rejectOpen(new Error("notification stream metadata timeout")), 5_000);
    const cleanup = () => clearTimeout(timer);
    stream.once("metadata", () => {
      cleanup();
      resolveOpen();
    });
    stream.once("error", (error) => {
      cleanup();
      rejectOpen(error);
    });
  });

  const cancelled = new Promise<boolean>((resolveCancelled, rejectCancelled) => {
    const timer = setTimeout(() => rejectCancelled(new Error("notification stream cancellation timeout")), 5_000);
    const finish = (value: boolean) => {
      clearTimeout(timer);
      resolveCancelled(value);
    };
    stream.once("status", (status: { code: number }) => finish(status.code === 1));
    stream.once("error", (error: { code?: number }) => finish(error.code === 1));
  });
  stream.cancel();
  return cancelled;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !/(?:AtMs|At|Id|Token|Hash|Ref)$/.test(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, stable(item)]),
  );
}

export async function runHostControlParityScenario(
  launcher: HostLauncher = resolveHostLauncher(),
  scratchParent = tmpdir(),
): Promise<HostControlParityResult> {
  const root = await mkdtemp(join(scratchParent, "hcp-"));
  const project = join(root, "project");
  const movedProject = join(root, "moved-project");
  await mkdir(project);
  await mkdir(movedProject);
  const running = await launcher.start({ root });
  const { client } = running;
  const networkFixture = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("parity-network");
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    networkFixture.once("error", rejectListen);
    networkFixture.listen(0, "127.0.0.1", () => resolveListen());
  });
  try {
    await client.handshake("electron-main", "loom-parity");

    const settings = await client.setSettings({ "parity.marker": "host-control" });
    assert.equal(settings["parity.marker"], "host-control");
    assert.equal((await client.getSettings())["parity.marker"], "host-control");

    const state = await client.updateState("parity", "marker", { left: 1 });
    assert.deepEqual(state, { left: 1 });
    assert.deepEqual(await client.updateState("parity", "marker", { right: 2 }, true), { left: 1, right: 2 });
    assert.deepEqual(await client.getState("parity", "marker"), { left: 1, right: 2 });
    assert.deepEqual(await client.deleteState("parity", "marker"), { deleted: true });
    assert.equal(await client.getState("parity", "marker"), undefined);

    const session = await client.createSession(project, "parity source", "parity-session");
    const transcriptTurn = await client.beginTurn(session.id, 1, "electron-main", "", "parity-transcript-turn");
    await client.appendMessage({ sessionId: session.id, turnId: transcriptTurn.turnId, message: { id: "parity-user", role: "user", content: "parity" } });
    await client.commitTurnResult({ ...transcriptTurn, status: "completed", messages: [{ id: "parity-answer", role: "assistant", content: "ok" }] });
    assert.ok((await client.searchSessions("parity")).hits.some((item) => item.session.id === session.id));
    await client.archiveSession(session.id, "parity-archive");
    await client.restoreSession(session.id, "parity-restore");
    await client.moveSessionProject(session.id, movedProject, "parity-move");
    const searched = await client.searchSessions("parity");

    const group = await client.createProjectGroup("parity group", [movedProject]);
    await client.renameProjectGroup(group.group.id, "parity group renamed");
    assert.equal((await client.getProjectGroupContext(movedProject)).context?.groupId, group.group.id);

    const firstProvider = await client.createProvider({
      id: "parity-provider-a",
      name: "Parity Provider A",
      baseUrl: "http://127.0.0.1:1/v1",
      apiStyle: "openai-completions",
      secretValue: "parity-secret-a",
      modelsJson: JSON.stringify([{ id: "parity-model" }]),
    });
    const secondProvider = await client.createProvider({
      id: "parity-provider-b",
      name: "Parity Provider B",
      authKind: "none",
    });
    await client.getProvider(firstProvider.provider.id);
    await client.updateProvider({ id: firstProvider.provider.id, name: "Parity Provider A2" });
    await client.setProviderSecret(firstProvider.provider.id, "parity-secret-a2");
    const resolvedProvider = await client.resolveProviderSecret({
      providerId: firstProvider.provider.id,
      purpose: "parity",
      principal: "electron-main",
    });
    assert.equal(resolvedProvider.secretValue, "parity-secret-a2");
    await client.cacheProviderModels(firstProvider.provider.id, [{ id: "parity-model" }], true);
    await client.listProviderModels(firstProvider.provider.id);
    await client.reorderProviders({ id: secondProvider.provider.id, targetId: firstProvider.provider.id, placement: "before" });
    await client.syncPluginProviders({ pluginId: "parity-plugin", providers: [{ id: "parity-plugin-model", name: "Parity Plugin", modelsJson: JSON.stringify([{ id: "parity-plugin-model" }]) }] });
    const providers = await client.listProviders(true);
    assert.deepEqual(await client.deleteProvider(secondProvider.provider.id), { ok: true });

    await client.setSecret("parity-secret", "secret-value");
    assert.equal((await client.getSecret("parity-secret")).value, "secret-value");
    assert.equal((await client.hasSecret("parity-secret")).has, true);
    await client.deleteSecret("parity-secret");
    const credential = await client.setCredential("parity-credential", "user", "parity", "credential-value", "parity");
    assert.equal((await client.getCredential(credential.credential.credentialId)).found, true);
    assert.equal((await client.resolveCredential({ credentialId: credential.credential.credentialId, purpose: "parity", principal: "electron-main" })).secretValue, "credential-value");
    const credentials = await client.listCredentials();
    await client.deleteCredential(credential.credential.credentialId);

    const notifications = await client.listNotifications({ unreadOnly: false });
    assert.ok(Array.isArray(notifications.notifications));
    await client.markAllNotificationsRead();
    await client.clearNotifications();

    const turn = await client.beginTurn(session.id, 2, "electron-main", "", "parity-turn");
    await client.saveInflightMessage({ sessionId: session.id, turnId: turn.turnId, message: { id: "parity-partial", role: "assistant", content: "partial" } });
    const recoveredInflight = (await client.recoverInflightMessages()).count;
    await client.recordUsage({ sessionId: session.id, turnId: turn.turnId, usage: { operationId: "parity-operation", inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    await client.commitTurnResult({
      sessionId: session.id,
      turnId: turn.turnId,
      runtimeGeneration: turn.runtimeGeneration,
      owner: turn.owner,
      leaseToken: turn.leaseToken,
      status: "completed",
      messages: [{ id: "parity-final", role: "assistant", content: "ok" }],
      notification: { status: "completed" },
    });
    const finalNotifications = await client.listNotifications({ unreadOnly: true });
    assert.ok(finalNotifications.notifications.length > 0);
    assert.deepEqual(await client.markNotificationRead(finalNotifications.notifications[0].id), { ok: true });

    const fixtureAddress = networkFixture.address();
    if (!fixtureAddress || typeof fixtureAddress === "string") throw new Error("parity fixture did not bind");
    const fixtureUrl = `http://127.0.0.1:${fixtureAddress.port}/parity`;
    await client.grantCapability(session.id, movedProject, "parity-network-grant", "network.outbound", "network.outbound");
    await client.grantCapability(session.id, movedProject, "parity-browser-grant", "browser.open", "browser.open");
    await client.grantCapability(session.id, movedProject, "parity-plugin-grant", "plugin.call", "plugin.call");
    const network = await client.executeNetworkRequest({
      sessionId: session.id,
      url: fixtureUrl,
      allowedDestinations: [`127.0.0.1:${fixtureAddress.port}`, "127.0.0.1"],
    });
    assert.equal(network.status, 200);
    assert.equal(network.body, "parity-network");
    const browser = await client.admitBrowserAction({
      sessionId: session.id,
      action: "navigate",
      url: fixtureUrl,
    });
    assert.equal(browser.admitted, true);
    const plugin = await client.admitPluginTool({
      sessionId: session.id,
      pluginId: "parity-plugin",
      toolName: "parityTool",
      argumentsJson: "{}",
      idempotencyKey: "parity-plugin-admission",
      toolCallId: "parity-plugin-call",
      principal: "electron-main",
    });
    assert.equal(plugin.admitted, true);
    const notificationStreamOpened = await openAndCancelNotificationStream(client);
    assert.equal(notificationStreamOpened, true);

    const configured = await client.executeDesktopRpc<Record<string, unknown>>("session.configure", {
      id: session.id, mode: "plan", permissionMode: "ask", thinkingLevel: "medium", fastMode: false,
    });
    assert.equal(configured.mode, "plan");
    await client.executeDesktopRpc("session.configure", {
      id: session.id, mode: "agent", permissionMode: "ask", thinkingLevel: "medium", fastMode: false,
    });
    const compatTurn = await client.executeDesktopRpc<{ turnId: string }>("session.beginTurn", { sessionId: session.id });
    assert.match(compatTurn.turnId, /^turn_/);
    const compatEnd = await client.executeDesktopRpc<{ ok: boolean }>("session.endTurn", { turnId: compatTurn.turnId, status: "completed" });
    assert.equal(compatEnd.ok, true);
    const title = await client.executeDesktopRpc<{ updated: boolean }>("session.deriveTitle", { id: session.id, title: "Parity title" });
    assert.equal(typeof title.updated, "boolean");
    const savedRevision = await client.executeDesktopRpc<Record<string, unknown>>("session.saveActiveRevision", { sessionId: session.id });
    assert.ok(savedRevision.revision || savedRevision.saved === null);
    const retracted = await client.executeDesktopRpc<{ retracted: boolean }>("session.retractPendingPrompt", { sessionId: session.id, userMessageId: "parity-user" });
    assert.equal(typeof retracted.retracted, "boolean");

    const collaborationParent = await client.createSession(movedProject, "Parity agent", undefined, false, { mode: "agent" });
    const collaborationSpawn = await client.executeDesktopRpc<{ sessionId: string; message: { id: string } }>("session.collaboration.spawn", {
      sourceSessionId: collaborationParent.id, pluginId: "parity-plugin", title: "Parity worker", content: "Inspect parity", idempotencyKey: "parity-spawn",
    });
    const collaborationStatus = await client.executeDesktopRpc<Record<string, unknown>>("session.collaboration.status", { sessionId: collaborationSpawn.sessionId });
    assert.equal(typeof collaborationStatus.status, "string");
    const collaborationList = await client.executeDesktopRpc<{ sessions: unknown[] }>("session.collaboration.list", {});
    assert.ok(Array.isArray(collaborationList.sessions));
    const collaborationMessage = await client.executeDesktopRpc<{ message: { id: string } }>("session.collaboration.message", { messageId: collaborationSpawn.message.id });
    assert.equal(collaborationMessage.message.id, collaborationSpawn.message.id);
    const collaborationTurn = await client.beginTurn(collaborationSpawn.sessionId, 1, "electron-main", "", "parity-collaboration-turn");
    await client.executeDesktopRpc("session.collaboration.bind", { messageId: collaborationSpawn.message.id, turnId: collaborationTurn.turnId });
    await client.commitTurnResult({
      ...collaborationTurn,
      status: "completed",
      messages: [{ id: "parity-collaboration-result", role: "assistant", content: "done" }],
    });
    await client.executeDesktopRpc("session.collaboration.settle", { turnId: collaborationTurn.turnId });
    const collaborationResult = await client.executeDesktopRpc<{ ready: boolean }>("session.collaboration.result", { sessionId: collaborationSpawn.sessionId, messageId: collaborationSpawn.message.id });
    assert.equal(typeof collaborationResult.ready, "boolean");
    const collaborationPending = await client.executeDesktopRpc<{ messages: unknown[] }>("session.collaboration.pending", { sessionId: collaborationSpawn.sessionId });
    assert.ok(Array.isArray(collaborationPending.messages));
    const cancelMessage = await client.executeDesktopRpc<{ message: { id: string } }>("session.collaboration.send", {
      sourceSessionId: collaborationParent.id, sessionId: collaborationSpawn.sessionId, pluginId: "parity-plugin", content: "Cancel parity", kind: "task", idempotencyKey: "parity-cancel",
    });
    await client.executeDesktopRpc("session.collaboration.cancel", { sessionId: collaborationSpawn.sessionId, messageId: cancelMessage.message.id });
    const failMessage = await client.executeDesktopRpc<{ message: { id: string } }>("session.collaboration.send", {
      sourceSessionId: collaborationParent.id, sessionId: collaborationSpawn.sessionId, pluginId: "parity-plugin", content: "Fail parity", kind: "task", idempotencyKey: "parity-fail",
    });
    await client.executeDesktopRpc("session.collaboration.fail", { messageId: failMessage.message.id, error: "parity failure" });

    const memory = await client.executeDesktopRpc<{ memory: { entries: unknown[] } }>("project.memory.set", {
      path: movedProject, entries: [{ id: "parity-memory", title: "Parity", content: "works" }],
    });
    const memoryRead = await client.executeDesktopRpc<{ memory: { entries: unknown[] } }>("project.memory.get", { path: movedProject });
    assert.equal(memory.memory.entries.length, 1);
    assert.equal(memoryRead.memory.entries.length, 1);
    const imported = await client.executeDesktopRpc<{ imported: number }>("scheduled.import", {
      tasks: [{ id: "parity-imported-task", title: "Parity import", prompt: "fixture", cadence: "manual", enabled: true }],
    });
    assert.equal(imported.imported, 1);

    const gitProject = join(root, "git-project");
    await mkdir(gitProject);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: gitProject });
    execFileSync("git", ["config", "user.email", "parity@example.invalid"], { cwd: gitProject });
    execFileSync("git", ["config", "user.name", "Host Parity"], { cwd: gitProject });
    await writeFile(join(gitProject, "README.md"), "parity\n");
    execFileSync("git", ["add", "README.md"], { cwd: gitProject });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: gitProject });
    const probe = await client.executeDesktopRpc<{ available: boolean }>("worktree.probe", { projectPath: gitProject });
    assert.equal(probe.available, true);
    const worktreeSession = await client.createSession(gitProject, "Parity worktree", undefined, true);
    const worktreeMethods = [
      ["worktree.location", { sessionId: worktreeSession.id }],
      ["worktree.setupCommand.get", { projectPath: gitProject }],
      ["worktree.setupCommand.set", { projectPath: gitProject, command: null }],
      ["worktree.setupLog", { sessionId: worktreeSession.id }],
      ["worktree.pendingWork", { sessionId: worktreeSession.id }],
      ["worktree.preview", { sessionId: worktreeSession.id }],
      ["worktree.behind", { sessionId: worktreeSession.id }],
      ["worktree.behindAll", {}],
      ["worktree.sync", { sessionId: worktreeSession.id }],
    ] as const;
    for (const [method, params] of worktreeMethods) await client.executeDesktopRpc(method, params);
    const preview = await client.executeDesktopRpc<{ preview: { previewToken: string } }>("worktree.preview", { sessionId: worktreeSession.id });
    await client.executeDesktopRpc("worktree.merge", { sessionId: worktreeSession.id, previewToken: preview.preview.previewToken });
    await client.deleteSession(worktreeSession.id, "trash", "parity-worktree-delete");
    const removed = await client.executeDesktopRpc<{ removed: boolean }>("projects.remove", { path: movedProject });
    assert.equal(typeof removed.removed, "boolean");

    return {
      launcher: launcher.name,
      settings,
      state,
      sessionSearchCount: searched.hits.length,
      providerCount: providers.providers.length,
      credentialCount: credentials.credentials.length,
      projectGroupCount: (await client.listProjectGroups()).groups.length,
      recoveredInflight,
      typedRpcParity: {
        networkStatus: network.status,
        browserAdmitted: browser.admitted,
        pluginAdmitted: plugin.admitted,
        notificationStreamOpened,
      },
      desktopRpcParity: {
        projectMemory: memoryRead.memory.entries.length === 1,
        scheduledImport: imported.imported,
        sessionCompat: compatEnd.ok,
        collaboration: true,
        worktree: true,
      },
    };
  } finally {
    await new Promise<void>((resolveClose) => networkFixture.close(() => resolveClose()));
    await running.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}

export function parityContract(result: HostControlParityResult): unknown {
  return stable({
    settings: result.settings,
    state: result.state,
    sessionSearchCount: result.sessionSearchCount,
    providerCount: result.providerCount,
    credentialCount: result.credentialCount,
    projectGroupCount: result.projectGroupCount,
    recoveredInflight: result.recoveredInflight,
    typedRpcParity: result.typedRpcParity,
    desktopRpcParity: result.desktopRpcParity,
  });
}
