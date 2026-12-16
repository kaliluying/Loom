import assert from "node:assert/strict";
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdir, writeFile, readFile, access, symlink, watch } from "node:fs/promises";
import { join, resolve } from "node:path";
import { IPC, ok, err } from "@loom/shared";
import { PythonReadTurn } from "../../apps/desktop/electron/main/python-read-turn.ts";
import { registerAgentIpc, type AgentIpcDependencies } from "../../apps/desktop/electron/main/ipc/agent-ipc.ts";
import { registerSessionIpc, type SessionIpcDependencies } from "../../apps/desktop/electron/main/ipc/session-ipc.ts";
import type { IpcRegistrar } from "../../apps/desktop/electron/main/ipc/types.ts";
import { resolveHostLauncher } from "./host-control-launcher.mts";
import { startHost, startProviderFixture } from "./python-host-scenario.mts";

const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
if (!profile) throw new Error("Read Turn E2E requires an isolated profile");
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const evidenceRoot = resolve(process.env.PI_PYTHON_READ_TURN_EVIDENCE ??
  ".artifacts/python-host-evidence");
const evidence = join(evidenceRoot, "ticket-08");
const artifactEvidence = join(evidenceRoot, "ticket-10");
const taskEvidence = join(evidenceRoot, "ticket-09");
const writeEvidence = join(evidenceRoot, "ticket-11");
const largeFixture = "immutable Read fixture\n".repeat(10_000);
let host: Awaited<ReturnType<typeof startHost>> | undefined;
let provider: Awaited<ReturnType<typeof startProviderFixture>> | undefined;
let window: BrowserWindow;
let adapter: PythonReadTurn | undefined;

async function js<T = unknown>(source: string): Promise<T> {
  return window.webContents.executeJavaScript(source, true);
}
async function until(source: string, timeoutMs = 15_000): Promise<void> {
  await js(`new Promise((resolve,reject)=>{const end=performance.now()+${timeoutMs};function check(){try{if(${source})return resolve();}catch{}if(performance.now()>end)return reject(new Error('Timed out: '+${JSON.stringify(source)}));requestAnimationFrame(check);}check();})`);
}
async function click(selector: string) {
  await until(`document.querySelector(${JSON.stringify(selector)})`);
  await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
}
async function send(content: string) {
  await js(`(()=>{const input=document.querySelector('#prompt');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(content)});input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await click("#send");
}
async function decision(label: string) {
  await until(`[...document.querySelectorAll('.permission-card button')].some(button=>button.textContent.trim()===${JSON.stringify(label)})`);
  await js(`[...document.querySelectorAll('.permission-card button')].find(button=>button.textContent.trim()===${JSON.stringify(label)}).click()`);
}
async function reload() {
  const loaded = new Promise<void>((resolveLoad) => window.webContents.once("did-finish-load", () => resolveLoad()));
  window.webContents.reload();
  await loaded;
  await until(`window.readTurnProbe && readTurnProbe().id`);
}
async function screenshot(name: string) {
  await settleRendering();
  await writeFile(join(evidence, `${name}.png`), (await window.webContents.capturePage()).toPNG());
}
async function settleRendering() {
  await js(`Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>{})))`);
  await js(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
}
async function expandTool(id: string) {
  const row = `[data-message-id="${id}"]`;
  await js(`(()=>{const section=document.querySelector(${JSON.stringify(row)})?.closest('.turn-process')??[...document.querySelectorAll('.turn-process')].at(-1);section?.querySelector(':scope > button[aria-expanded="false"]')?.click();})()`);
  await until(`document.querySelector(${JSON.stringify(row)})`);
  await js(`document.querySelector(${JSON.stringify(`${row} .tool-row-header[aria-expanded="false"]`)})?.click()`);
}
async function assertTurnTokens(tokens: number) {
  await until(`[...document.querySelectorAll('.turn-usage-total')].at(-1)?.textContent===${JSON.stringify(String(tokens))}`);
  assert.equal(await js("document.querySelectorAll('.turn-usage-total').length > 0 && [...document.querySelectorAll('.turn-usage-total')].at(-1).textContent"), String(tokens));
}
function providerText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => part && typeof part === "object" && "text" in part && typeof part.text === "string"
    ? [part.text] : []).join("\n");
}

void app.whenReady().then(async () => {
  const results: string[] = [];
  try {
    await mkdir(evidence, { recursive: true });
    await mkdir(artifactEvidence, { recursive: true });
    await mkdir(taskEvidence, { recursive: true });
    await mkdir(writeEvidence, { recursive: true });
    const project = join(profile!, "project");
    await mkdir(project);
    await writeFile(join(project, "README.md"), "Read Turn fixture file\n");
    await writeFile(join(project, "LARGE.txt"), largeFixture);
    await writeFile(join(project, "BINARY.bin"), Buffer.from([0, 255, 23, 0, 128]));
    await writeFile(join(project, "cancel-regex.txt"), `${"a".repeat(16_000)}!\n`);
    await writeFile(join(project, "fixture.py"), "Fixture marker searchable\n");
    await writeFile(join(project, "large-search.txt"), "Fixture marker searchable with a bounded payload\n".repeat(3_000));
    await writeFile(join(project, "hidden.py"), "Fixture marker ignored by workspace rules\n");
    await writeFile(join(project, "gitignored.py"), "Fixture marker ignored by git rules\n");
    await writeFile(join(project, ".loomignore"), "hidden.py\n");
    await writeFile(join(project, ".gitignore"), "gitignored.py\n");
    await mkdir(join(project, "dist"));
    await writeFile(join(project, "dist", "built.py"), "Fixture marker ignored by defaults\n");
    const launcher = resolveHostLauncher();
    host = await startHost(profile!, {}, undefined, launcher);
    await host.client.handshake("electron-main");
    provider = await startProviderFixture();
    window = new BrowserWindow({
      title: "Python Read Turn acceptance", width: 1120, height: 850,
      show: process.env.PI_PYTHON_READ_TURN_SHOW === "1",
      webPreferences: {
        preload: resolve("apps/desktop/out/python-read-turn/preload.cjs"),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    window.webContents.on("console-message", (event) => console.log(event.message));
    const channels = new Set<string>();
    const registrar: IpcRegistrar = {
      ipcMain,
      handle(channel, handler) {
        channels.add(channel);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, async (event, ...args: unknown[]) => {
          assert.equal(event.sender, window.webContents);
          try { return ok(await handler(...args)); }
          catch (error) { return err("INTERNAL", error instanceof Error ? error.message : String(error)); }
        });
      },
      handleWithEvent() { throw new Error("Unexpected event-scoped registration"); },
      assertMainWindowSender() {},
    };
    const registerAdapter = () => {
      adapter = new PythonReadTurn({
        client: host!.client, provider: provider!.provider,
        emit: (event) => { if (!window.isDestroyed()) window.webContents.send(IPC.event.agentMessage, event); },
      });
      const dependencies = { registrar, pythonReadTurn: adapter, getHost: () => null, getSidecar: () => null, getAgentHostBridge: () => null };
      registerAgentIpc(dependencies as unknown as AgentIpcDependencies);
      registerSessionIpc(dependencies as unknown as SessionIpcDependencies);
    };
    registerAdapter();
    // Notifications remain inside the fixture; never show an OS banner.
    ipcMain.handle(IPC.invoke.notificationShowNative, () => ok({ shown: false }));
    await window.loadFile(resolve("apps/desktop/out/python-read-turn/index.html"), { query: { project } });
    if (process.env.PI_PYTHON_READ_TURN_MANUAL === "1") {
      window.show();
      await new Promise<void>((closed) => window.once("closed", closed));
      return;
    }
    await click("#new-session");
    await until(`readTurnProbe().id`);
    const id = await js<string>("readTurnProbe().id");
    assert.ok(channels.has(IPC.invoke.agentPrompt) && channels.has(IPC.invoke.sessionGet));
    await send("read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    assert.equal((await host.client.getSnapshot(id)).turns.at(-1)?.status, "running");
    await screenshot("permission-running");
    await reload();
    await until(`readTurnProbe().permissions.length===1`);
    const oldRequest = await js<string>("readTurnProbe().permissions[0].requestId");
    await decision("Deny");
    await until(`document.querySelector('#outcome').textContent==='denied'`);
    const denied = await host.client.getSnapshot(id);
    const deniedMessages = denied.session.messagesJson!.map((json) => JSON.parse(json));
    assert.ok(deniedMessages.some((message) => message.role === "tool" && message.isError));
    assert.ok(!deniedMessages.some((message) => JSON.stringify(message).includes("Read Turn fixture file")));
    results.push("denied Read; running Snapshot and pending permission restored after reload");

    await click("#new-session");
    await until(`readTurnProbe().id!==${JSON.stringify(id)}`);
    const allowedId = await js<string>("readTurnProbe().id");
    await send("plain fixture response");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    await assertTurnTokens(6);
    await reload();
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    await assertTurnTokens(6);
    results.push("single-request usage remains 6 tokens before and after reload");
    await send("read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const completed = await host.client.getSnapshot(allowedId);
    const messages = completed.session.messagesJson!.map((json) => JSON.parse(json));
    const tool = messages.find((message) => message.role === "tool");
    assert.equal(tool.toolName, "Read");
    assert.equal(tool.toolArgs.path, "README.md");
    assert.equal(tool.isError, false);
    assert.match(JSON.stringify(tool.toolResult), /Read Turn fixture file/);
    assert.ok(completed.events.some((event) => event.type === "capability.revoked"));
    const completedTurn = await host.client.getTurn(completed.turns.at(-1)!.turnId);
    assert.equal(JSON.parse(completedTurn.usageJson!).totalTokens, 15);
    assert.equal(JSON.parse(completedTurn.usageJson!).operations.length, 2);
    await assertTurnTokens(15);
    await reload();
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    assert.deepEqual((await js<Array<{ id: string }>>("readTurnProbe().messages")).map((message) => message.id), messages.map((message) => message.id));
    await assertTurnTokens(15);
    await screenshot("completed-reloaded");
    results.push("approved Read through production IPC; durable tool fields and reload transcript");

    await send("read through Python Host narrated");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    await assertTurnTokens(15);
    await reload();
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    await assertTurnTokens(15);
    results.push("visible tool-selection response and aggregate ledger display 15 tokens without duplication");

    await send("read through Python Host missing file");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='failed'`);
    await reload();
    await until(`document.querySelector('#outcome').textContent==='failed'`);
    const missingTurn = await host.client.getTurn((await host.client.getSnapshot(allowedId)).turns.at(-1)!.turnId);
    const missing = missingTurn.messagesJson.map((json) => JSON.parse(json)).find((message) => message.role === "tool");
    assert.equal(missing.toolResult.details.errorCode, "TOOL_NOT_FOUND");
    assert.equal(missing.toolResult.details.denied, false);
    results.push("approved missing-file Read remains a tool failure after reload, not a denial");

    await send("read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    const cancelledRequest = await js<string>("readTurnProbe().permissions[0].requestId");
    await click("#stop");
    await until(`document.querySelector('#outcome').textContent==='cancelled'`);
    assert.equal((await host.client.getSnapshot(allowedId)).turns.at(-1)?.status, "cancelled");
    const cancelledTurn = await host.client.getTurn((await host.client.getSnapshot(allowedId)).turns.at(-1)!.turnId);
    assert.equal(JSON.parse(cancelledTurn.usageJson!).totalTokens, 9);
    await assertTurnTokens(9);
    const stale = await js<{ ok: boolean }>(`window.loom.invoke(${JSON.stringify(IPC.invoke.toolResolvePermission)},{requestId:${JSON.stringify(cancelledRequest)},decision:'allow-session'})`);
    assert.equal(stale.ok, false);
    const older = await js<{ ok: boolean }>(`window.loom.invoke(${JSON.stringify(IPC.invoke.toolResolvePermission)},{requestId:${JSON.stringify(oldRequest)},decision:'allow-once'})`);
    assert.equal(older.ok, false);
    await reload();
    await until(`document.querySelector('#outcome').textContent==='cancelled' && readTurnProbe().permissions.length===0`);
    await assertTurnTokens(9);
    results.push("cancel pending Read; await agent_end and durable cancelled commit; stale approval rejected");

    const existingIds = await js<string[]>("readTurnProbe().messages.map(message=>message.id)");
    await send("cancel after partial");
    await until(`readTurnProbe().messages.some(message=>!${JSON.stringify(existingIds)}.includes(message.id) && message.role==='assistant' && message.content.includes('fixture '))`);
    await click("#stop");
    await until(`document.querySelector('#outcome').textContent==='cancelled'`);
    const partial = (await host.client.getSnapshot(allowedId)).session.messagesJson!.map((json) => JSON.parse(json));
    assert.ok(partial.some((message) => !existingIds.includes(message.id) && message.role === "assistant" && message.content.includes("fixture ")));
    results.push("cancel streaming Runtime; final partial assistant retained");

    await send("read through Python Host provider failure");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='failed'`);
    const failed = await host.client.getTurn((await host.client.getSnapshot(allowedId)).turns.at(-1)!.turnId);
    assert.equal(JSON.parse(failed.usageJson!).totalTokens, 9);
    await assertTurnTokens(9);
    await reload();
    await until(`document.querySelector('#outcome').textContent==='failed'`);
    await assertTurnTokens(9);
    assert.ok((await host.client.getSnapshot(allowedId)).events.some((event) => event.type === "turn.failed"));
    results.push("fixture provider failure and failed Snapshot recovery");
    assert.equal(await js("typeof window.require"), "undefined");
    assert.equal(await js("typeof window.loom.channels"), "object");
    await screenshot("failed-reloaded");

    await send("read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow for this chat");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const granted = await host.client.getSnapshot(allowedId);
    const grantId = JSON.parse(granted.events.findLast((event) => event.type === "capability.granted")!.payloadJson).grantId;
    await host.client.revokeCapability(allowedId, project, grantId);
    await send("read through Python Host");
    await until(`document.querySelector('#outcome').textContent==='denied'`);
    assert.equal(await js("readTurnProbe().permissions.length"), 0);
    const revoked = await host.client.getSnapshot(allowedId);
    assert.equal(revoked.events.filter((event) => event.type === "capability.granted").length,
      granted.events.filter((event) => event.type === "capability.granted").length);
    results.push("session approval cannot bypass Host revocation or silently regrant");

    const runtimeIds = await js<string[]>("readTurnProbe().messages.map(message=>message.id)");
    await send("cancel after partial");
    await until(`readTurnProbe().messages.some(message=>!${JSON.stringify(runtimeIds)}.includes(message.id) && message.role==='assistant' && message.content.includes('fixture '))`);
    await adapter!.dispose();
    await until(`document.querySelector('#outcome').textContent==='failed'`);
    const runtimeFailure = await host.client.getTurn((await host.client.getSnapshot(allowedId)).turns.at(-1)!.turnId);
    assert.equal(runtimeFailure.errorCode, "RUNTIME_DISCONNECTED");
    assert.ok(runtimeFailure.messagesJson.some((json) => JSON.parse(json).role === "assistant" && JSON.parse(json).content.includes("fixture ")));
    registerAdapter();
    results.push("Runtime disposal commits a failed Turn and preserves staged transcript");

    await click("#new-session");
    await until(`readTurnProbe().id!==${JSON.stringify(allowedId)}`);
    const interruptedId = await js<string>("readTurnProbe().id");
    await send("read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    const disconnectedRequest = await js<string>("readTurnProbe().permissions[0].requestId");
    await host.stop();
    const unavailable = await js<{ ok: boolean }>(`window.loom.invoke(${JSON.stringify(IPC.invoke.sessionGet)},{id:${JSON.stringify(interruptedId)}})`);
    assert.equal(unavailable.ok, false);
    await adapter!.dispose();
    host = await startHost(profile!, {}, [resolve("scripts/e2e/python-search-cancellation-host.py")], launcher);
    await host.client.handshake("electron-main");
    registerAdapter();
    await reload();
    await until(`document.querySelector('#outcome').textContent==='interrupted' && !readTurnProbe().running && readTurnProbe().permissions.length===0`);
    const disconnectedApproval = await js<{ ok: boolean }>(`window.loom.invoke(${JSON.stringify(IPC.invoke.toolResolvePermission)},{requestId:${JSON.stringify(disconnectedRequest)},decision:'allow-once'})`);
    assert.equal(disconnectedApproval.ok, false);
    const recovered = await host.client.getSnapshot(allowedId);
    assert.deepEqual(recovered.session.messagesJson, (await host.client.getSession(allowedId)).messagesJson);
    await screenshot("host-restarted");
    results.push("Host disconnect fails closed; restart Snapshot fences interrupted Turn, restores durable history and rejects stale approval");
    await click("#new-session");
    await until(`readTurnProbe().id!==${JSON.stringify(interruptedId)}`);
    const artifactSessionId = await js<string>("readTurnProbe().id");
    await send("bounded large read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const artifactTool = (await host.client.getSnapshot(artifactSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.role === "tool");
    const artifactResult = artifactTool.toolResult as {
      content: Array<{ text?: unknown }>;
      details: { artifact: { id: string; sessionId: string; size: number }; truncated: boolean };
    };
    const artifact = artifactResult.details.artifact;
    const initialPreview = artifactResult.content.find((part) => typeof part.text === "string")?.text as string;
    assert.equal(artifactTool.toolArgs.maxBytes, 70_000);
    assert.equal(artifactResult.details.truncated, true);
    assert.equal(artifact.sessionId, artifactSessionId);
    assert.equal(artifact.size, 70_000);
    assert.equal(Buffer.byteLength(initialPreview), 8_192);
    assert.equal(initialPreview, largeFixture.slice(0, 8_192));
    assert.ok(JSON.stringify(artifactTool).length < 48_000);
    const artifactSelector = `[data-testid="tool-artifact-preview"][data-artifact-id="${artifact.id}"]`;
    // Expand the production tool row that owns this durable Artifact.
    await expandTool(artifactTool.id);
    const renderedInitialPreview = await js<string>(`document.querySelector(${JSON.stringify(`${artifactSelector} .tool-row-content`)})?.textContent`);
    assert.equal(Buffer.byteLength(renderedInitialPreview), 8_192);
    assert.equal(renderedInitialPreview, initialPreview);
    const providerFollowup = provider!.requests.find((request) =>
      Array.isArray(request.messages) && (request.messages as Array<Record<string, unknown>>).some((message) =>
        message.role === "tool" && providerText(message.content).includes("immutable Read fixture")));
    assert.ok(providerFollowup, "the next Provider request must contain the bounded Artifact preview");
    const providerPreview = (providerFollowup.messages as Array<Record<string, unknown>>)
      .find((message) => message.role === "tool" && providerText(message.content).includes("immutable Read fixture"));
    assert.equal(providerText(providerPreview?.content), initialPreview);
    await click(`${artifactSelector} [data-testid="tool-artifact-read"]`);
    await until(`document.querySelector(${JSON.stringify(`${artifactSelector} [data-testid="tool-artifact-range"]`)})?.textContent.includes('65536')`);
    assert.match(await js<string>(`document.querySelector(${JSON.stringify(`${artifactSelector} [data-testid="tool-artifact-chunk"]`)}).textContent`), /immutable Read fixture/);
    await click(`${artifactSelector} [data-testid="tool-artifact-read"]`);
    await until(`document.querySelector(${JSON.stringify(`${artifactSelector} [data-testid="tool-artifact-range"]`)})?.textContent.includes('70000')`);
    await js(`document.querySelector(${JSON.stringify(`${artifactSelector} [data-testid="tool-artifact-read"]`)}).scrollIntoView({block:'center'})`);
    await settleRendering();
    await writeFile(join(artifactEvidence, "large-preview.png"), (await window.webContents.capturePage()).toPNG());
    await reload();
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    assert.ok((await js<Array<{ toolResult?: { details?: { artifact?: { id: string } } } }>>("readTurnProbe().messages"))
      .some((message) => message.toolResult?.details?.artifact?.id === artifact.id));
    const deniedArtifact = await js<{ ok: boolean }>(`window.loom.invoke(${JSON.stringify(IPC.invoke.toolReadArtifact)},{sessionId:${JSON.stringify(id)},artifactId:${JSON.stringify(artifact.id)},offset:0,length:1})`);
    assert.equal(deniedArtifact.ok, false);
    results.push("Artifact Read through production IPC and tool consumer; bounded chunk paging, durable identity after reload, foreign Session denied");

    const sessionCount = (await host.client.listSessions()).sessions.length;
    await send("delegate fixture normal");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const taskSnapshot = await host.client.getSnapshot(artifactSessionId);
    const task = taskSnapshot.tasks.at(-1)!;
    assert.equal(task.status, "completed");
    assert.equal((await host.client.listSessions()).sessions.length, sessionCount);
    const taskMessages = taskSnapshot.session.messagesJson!.map((json) => JSON.parse(json));
    const taskTool = taskMessages.findLast((message) => message.toolName === "Task");
    assert.equal(taskTool.id, task.parentToolCallId);
    assert.ok(taskMessages.some((message) => message.toolName === "Read" && message.parentToolCallId === taskTool.id));
    await expandTool(taskTool.id);
    await until(`document.querySelector(${JSON.stringify(`[data-message-id="${taskTool.id}"]`)})?.textContent.includes('reader')`);
    await until(`document.querySelector('#outcome').textContent==='completed' && !readTurnProbe().running`);
    await js(`document.querySelector(${JSON.stringify(`[data-message-id="${taskTool.id}"]`)}).scrollIntoView({block:'center'})`);
    await settleRendering();
    await writeFile(join(taskEvidence, "completed-task.png"), (await window.webContents.capturePage()).toPNG());
    await reload();
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    assert.ok((await js<Array<{ id: string }>>("readTurnProbe().messages")).some((message) => message.id === taskTool.id));
    results.push("Task delegates a real child Read through permission IPC; completed projection and child ownership survive reload without another Session");

    await send("delegate fixture task-stop pending permission");
    await provider!.taskStopRequest;
    await until(`readTurnProbe().permissions.length===1`);
    const pendingInteractive = await js<{ ok: boolean; data?: { permissions: unknown[] } }>(
      `window.loom.invoke(${JSON.stringify(IPC.invoke.pendingInteractive)},{sessionId:${JSON.stringify(artifactSessionId)}})`);
    assert.equal(pendingInteractive.ok, true);
    assert.equal(pendingInteractive.data?.permissions.length, 1);
    const beforeTaskStop = await host.client.getSnapshot(artifactSessionId);
    const delegatedTurnId = beforeTaskStop.turns.at(-1)!.turnId;
    const pendingTask = beforeTaskStop.tasks.find((item) => item.turnId === delegatedTurnId);
    assert.ok(pendingTask);
    assert.equal(pendingTask.status, "running");
    provider!.releaseTaskStop();
    try {
      await until(`document.querySelector('#outcome').textContent==='completed' && !readTurnProbe().running && readTurnProbe().permissions.length===0`);
    } catch (error) {
      const snapshot = await host!.client.getSnapshot(artifactSessionId);
      const messages = snapshot.session.messagesJson!.map((json) => JSON.parse(json) as Record<string, unknown>);
      const ui = await js<{ outcome: string; running: boolean; permissions: number }>(
        `(()=>{const probe=readTurnProbe();return {outcome:document.querySelector('#outcome')?.textContent??'',running:probe.running,permissions:probe.permissions.length}})()`);
      console.error("PYTHON_READ_TURN_TASK_STOP_DIAGNOSTICS " + JSON.stringify({
        ui,
        turns: snapshot.turns.map(({ status, errorCode }) => ({ status, errorCode })),
        tasks: snapshot.tasks.map(({ status, errorCode }) => ({ status, errorCode })),
        tools: messages.filter((message) => message.role === "tool").slice(-6).map((message) => {
          const result = message.toolResult as { details?: { errorCode?: unknown; status?: unknown } } | undefined;
          return {
            toolName: message.toolName,
            toolStatus: message.toolStatus,
            isError: message.isError,
            errorCode: result?.details?.errorCode,
            resultStatus: result?.details?.status,
            resultShape: JSON.stringify(message.toolResult).slice(0, 800),
          };
        }),
        activeProviderRequests: provider!.activeRequests(),
      }));
      throw error;
    }
    const afterTaskStop = await host.client.getSnapshot(artifactSessionId);
    assert.equal(afterTaskStop.turns.at(-1)?.status, "completed");
    assert.equal(afterTaskStop.tasks.find((item) => item.taskId === pendingTask.taskId)?.status, "cancelled");
    const stoppedTaskTool = afterTaskStop.session.messagesJson!.map((json) => JSON.parse(json))
      .findLast((message) => message.toolName === "TaskStop");
    assert.ok(stoppedTaskTool);
    assert.equal(stoppedTaskTool.isError, false);
    assert.ok(JSON.stringify(stoppedTaskTool.toolResult).includes('"status":"stopped"'));
    assert.ok(!afterTaskStop.session.messagesJson!.map((json) => JSON.parse(json)).some((message) =>
      message.toolName === "Read" && message.parentToolCallId === pendingTask.parentToolCallId && message.toolStatus === "success"));
    const clearedInteractive = await js<{ ok: boolean; data?: { permissions: unknown[] } }>(
      `window.loom.invoke(${JSON.stringify(IPC.invoke.pendingInteractive)},{sessionId:${JSON.stringify(artifactSessionId)}})`);
    assert.equal(clearedInteractive.ok, true);
    assert.equal(clearedInteractive.data?.permissions.length, 0);
    const childRequests = provider!.requests.filter((request) =>
      Array.isArray(request.messages) && (request.messages as Array<Record<string, unknown>>).some((message) =>
        providerText(message.content).includes("read through Python Host child task-stop permission")));
    assert.equal(childRequests.length, 1, "cancelled child must not issue another Provider request");
    assert.equal(provider!.activeRequests(), 0, "TaskStop must leave no Provider stream open");
    results.push("TaskStop cancels a child awaiting Read permission; Host Task settles cancelled, permission clears, and no child Provider stream remains");

    // A Read session approval must not suppress the distinct high-risk Write card.
    await send("read through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow for this chat");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    await send("write through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    assert.equal(await js("readTurnProbe().permissions[0].toolName"), "Write");
    assert.equal(await js("readTurnProbe().permissions[0].risk"), "high");
    await reload();
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Deny");
    await until(`document.querySelector('#outcome').textContent==='denied'`);
    await assert.rejects(access(join(project, "WRITE.txt")));
    const deniedWrite = (await host.client.getSnapshot(artifactSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.toolName === "Write");
    assert.equal(deniedWrite.toolStatus, "denied");
    await send("write through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    assert.equal(await readFile(join(project, "WRITE.txt"), "utf8"), "Python Host approved Write fixture\n");
    const written = (await host.client.getSnapshot(artifactSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.toolName === "Write");
    assert.equal(written.isError, false);
    assert.equal(written.toolStatus, "success");
    await expandTool(written.id);
    await settleRendering();
    await writeFile(join(writeEvidence, "completed-write.png"), (await window.webContents.capturePage()).toPNG());
    await reload();
    assert.ok((await js<Array<{ id: string }>>("readTurnProbe().messages")).some((message) => message.id === written.id));
    await send("write through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await click("#stop");
    await until(`document.querySelector('#outcome').textContent==='cancelled'`);
    assert.equal(await readFile(join(project, "WRITE.txt"), "utf8"), "Python Host approved Write fixture\n");
    await send("write through Python Host escape");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='denied'`);
    await assert.rejects(access(join(profile!, "outside.txt")));
    const rejectedWrite = (await host.client.getSnapshot(artifactSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.toolName === "Write");
    assert.equal(rejectedWrite.isError, true);
    assert.equal(rejectedWrite.toolStatus, "denied");
    assert.equal(await readFile(join(project, "README.md"), "utf8"), "Read Turn fixture file\n");
    results.push("Write requires a separate high-risk permission after session Read approval; deny/reload, allow-once durable result, pending cancellation and path escape preserve unrelated files");

    await click("#new-session");
    await until(`readTurnProbe().id!==${JSON.stringify(artifactSessionId)}`);
    const searchSessionId = await js<string>("readTurnProbe().id");
    const executeGlob = host.client.executeGlob.bind(host.client);
    let firstGlobResult: Awaited<ReturnType<typeof executeGlob>> | undefined;
    let duplicateGlobResult: Awaited<ReturnType<typeof executeGlob>> | undefined;
    host.client.executeGlob = async (...args) => {
      const first = await executeGlob(...args);
      firstGlobResult = first;
      duplicateGlobResult = await executeGlob(...args);
      return first;
    };
    await send("glob search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    assert.equal(await js("readTurnProbe().permissions[0].toolName"), "Glob");
    assert.equal(await js("readTurnProbe().permissions[0].risk"), "low");
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    host.client.executeGlob = executeGlob;
    assert.ok(firstGlobResult && duplicateGlobResult);
    assert.equal(duplicateGlobResult.resultHash, firstGlobResult.resultHash);
    assert.equal(duplicateGlobResult.eventRevision, firstGlobResult.eventRevision);
    const globDetails = JSON.parse(firstGlobResult.content.find((item) => item.kind === "json")!.json!) as {
      matches: string[]; count: number; truncated: boolean;
    };
    assert.deepEqual(globDetails.matches, ["fixture.py"]);
    assert.equal(globDetails.count, 1);
    assert.equal(globDetails.truncated, false);
    const globTool = (await host.client.getSnapshot(searchSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.role === "tool");
    assert.equal(globTool.toolName, "Glob");
    assert.deepEqual(globTool.toolResult.details.matches, ["fixture.py"]);
    assert.equal(globTool.toolResult.details.truncated, false);
    results.push("Renderer Glob permission and durable result; .loomignore, .gitignore, and default exclusions; duplicate Main gRPC retry returns the committed result");

    await send("grep search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    assert.equal(await js("readTurnProbe().permissions[0].toolName"), "Grep");
    assert.equal(await js("readTurnProbe().permissions[0].risk"), "low");
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const grepTool = (await host.client.getSnapshot(searchSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.role === "tool");
    assert.equal(grepTool.toolName, "Grep");
    assert.deepEqual(grepTool.toolResult.details.matches, [
      { path: "fixture.py", line: 1, text: "Fixture marker searchable" },
    ]);
    assert.equal(grepTool.toolResult.details.files, 1);
    assert.equal(grepTool.toolResult.details.truncated, false);
    assert.match(grepTool.toolResult.details.tags["fixture.py"], /^[0-9A-F]{4}$/);
    results.push("Renderer Grep permission, case-insensitive fixture match, and durable structured transcript");

    await send("grep empty search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const emptyGrep = (await host.client.getSnapshot(searchSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.role === "tool");
    assert.deepEqual(emptyGrep.toolResult.details.matches, []);
    assert.equal(emptyGrep.toolResult.details.count, 0);
    assert.equal(emptyGrep.toolResult.details.truncated, false);

    await writeFile(join(profile!, "outside.txt"), "outside fixture marker\n");
    await writeFile(join(profile!, "outside-search.py"), "Fixture marker must stay outside\n");
    await symlink(join(profile!, "outside-search.py"), join(project, "escape.py"));
    await send("grep scope escape search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`['denied','failed'].includes(document.querySelector('#outcome').textContent)`);
    assert.equal(await readFile(join(profile!, "outside.txt"), "utf8"), "outside fixture marker\n");
    const searchSnapshot = await host.client.getSnapshot(searchSessionId);
    const scopeAudit = searchSnapshot.events.filter((event) => event.type === "audit.read")
      .map((event) => JSON.parse(event.payloadJson) as Record<string, unknown>);
    assert.ok(scopeAudit.some((event) => event.toolName === "Grep" && event.decision === "denied"));
    assert.ok(!searchSnapshot.events.some((event) => event.payloadJson.includes("../outside.txt")));

    await send("grep symlink escape search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`['denied','failed'].includes(document.querySelector('#outcome').textContent)`);
    const symlinkTool = (await host.client.getSnapshot(searchSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.role === "tool");
    assert.equal(symlinkTool.toolStatus, "denied");
    assert.equal(await readFile(join(profile!, "outside-search.py"), "utf8"), "Fixture marker must stay outside\n");

    await send("grep large results search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await until(`document.querySelector('#outcome').textContent==='completed'`);
    const largeSearchTool = (await host.client.getSnapshot(searchSessionId)).session.messagesJson!
      .map((json) => JSON.parse(json)).findLast((message) => message.role === "tool");
    const largeSearchDetails = largeSearchTool.toolResult.details as {
      matches: Array<{ path: string; line: number; text: string }>;
      count: number; truncated: boolean; notice: string;
    };
    assert.ok(largeSearchDetails.truncated);
    assert.ok(largeSearchDetails.notice.length > 0);
    assert.ok(largeSearchDetails.matches.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(largeSearchDetails)) < 128 * 1024);
    results.push("Symlink escapes are denied and large Grep results retain truncation notice within the 128 KiB payload budget");

    const grepStarted = (async () => {
      for await (const event of watch(profile!, { signal: AbortSignal.timeout(15_000) })) {
        if (event.filename === "search-started") return;
      }
      throw new Error("Search worker did not reach the cancellation barrier");
    })();
    await send("grep running cancel search through Python Host");
    await until(`readTurnProbe().permissions.length===1`);
    await decision("Allow once");
    await grepStarted;
    await click("#stop");
    // Stop must interrupt the worker before the client's five-second RPC deadline.
    await until(`document.querySelector('#outcome').textContent==='cancelled'`, 3_000);
    const cancelledSearch = await host.client.getSnapshot(searchSessionId);
    assert.equal(cancelledSearch.turns.at(-1)?.status, "cancelled");
    const cancelledSearchAudit = cancelledSearch.events.filter((event) => event.type === "audit.read")
      .map((event) => JSON.parse(event.payloadJson) as Record<string, unknown>);
    assert.ok(cancelledSearchAudit.some((event) => event.toolName === "Grep" &&
      event.reason === "cancelled" && event.outcome === "cancelled"));
    assert.equal(await js("typeof window.require"), "undefined");
    assert.equal(await js("typeof window.sqlite3"), "undefined");
    results.push("Grep rejects an escaped path without exposing it to audit; Renderer cancellation reaches Main/gRPC and leaves a bounded terminal Host audit");
    await adapter!.dispose();
    registerAdapter();
    await reload();
    await until(`document.querySelector('#outcome').textContent==='cancelled'`);
    assert.equal((await host.client.getSnapshot(searchSessionId)).turns.at(-1)?.status, "cancelled");
    results.push("Search Turn cancellation and committed transcript recover from Python Snapshot after Main recreation");

    await adapter!.dispose();
    await host.stop();
    host = await startHost(profile!, {}, undefined, launcher);
    await host.client.handshake("electron-main");
    registerAdapter();
    await reload();
    await until(`document.querySelector('#outcome').textContent==='cancelled'`);
    const recoveredArtifact = await js<{ ok: boolean; data: { dataBase64: string } }>(
      `window.loom.invoke(${JSON.stringify(IPC.invoke.toolReadArtifact)},{sessionId:${JSON.stringify(artifactSessionId)},artifactId:${JSON.stringify(artifact.id)},offset:0,length:23})`);
    assert.equal(recoveredArtifact.ok, true);
    assert.equal(Buffer.from(recoveredArtifact.data.dataBase64, "base64").toString(), "immutable Read fixture\n");
    await writeFile(join(evidence, "results.json"), JSON.stringify({ results, profile: "temporary", provider: "loopback SSE fixture", status: "PASS" }, null, 2));
    await writeFile(join(artifactEvidence, "electron-results.json"), JSON.stringify({
      status: "PASS", provider: "loopback SSE fixture", profile: "temporary",
      results: results.filter((result) => result.includes("Artifact")),
      hostRestartRetrieval: true,
    }, null, 2));
    await writeFile(join(taskEvidence, "electron-results.json"), JSON.stringify({
      status: "PASS", provider: "loopback SSE fixture", profile: "temporary",
      results: results.filter((result) => result.startsWith("Task")),
    }, null, 2));
    await writeFile(join(writeEvidence, "electron-results.json"), JSON.stringify({
      status: "PASS", provider: "loopback SSE fixture", profile: "temporary",
      results: results.filter((result) => result.startsWith("Write")),
      hostRestartRecovery: (await host.client.getSnapshot(artifactSessionId)).session.messagesJson!
        .map((json) => JSON.parse(json)).some((message) => message.id === written.id),
    }, null, 2));
    console.log("python-read-turn-electron: PASS " + JSON.stringify(results));
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
    if (window && !window.isDestroyed()) await screenshot("failure").catch(() => undefined);
  } finally {
    await adapter?.dispose();
    await host?.stop();
    await provider?.close();
    if (window && !window.isDestroyed()) window.destroy();
    app.exit(process.exitCode ?? 0);
  }
});
