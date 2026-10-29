import assert from "node:assert/strict";
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { IPC, ok, err } from "@pi-desktop/shared";
import { PythonReadTurn } from "../../apps/desktop/electron/main/python-read-turn.ts";
import { registerAgentIpc, type AgentIpcDependencies } from "../../apps/desktop/electron/main/ipc/agent-ipc.ts";
import { registerSessionIpc, type SessionIpcDependencies } from "../../apps/desktop/electron/main/ipc/session-ipc.ts";
import type { IpcRegistrar } from "../../apps/desktop/electron/main/ipc/types.ts";
import { startHost, startProviderFixture } from "./python-host-scenario.mts";

const profile = process.env.PI_PYTHON_HOST_TEST_PROFILE;
if (!profile) throw new Error("Read Turn E2E requires an isolated profile");
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const evidence = resolve(".scratch/python-host-agent-foundation/evidence/ticket-08");
let host: Awaited<ReturnType<typeof startHost>> | undefined;
let provider: Awaited<ReturnType<typeof startProviderFixture>> | undefined;
let window: BrowserWindow;
let adapter: PythonReadTurn | undefined;

async function js<T = unknown>(source: string): Promise<T> {
  return window.webContents.executeJavaScript(source, true);
}
async function until(source: string): Promise<void> {
  await js(`new Promise((resolve,reject)=>{const end=performance.now()+15000;function check(){try{if(${source})return resolve();}catch{}if(performance.now()>end)return reject(new Error('Timed out: '+${JSON.stringify(source)}));requestAnimationFrame(check);}check();})`);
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
  await writeFile(join(evidence, `${name}.png`), (await window.webContents.capturePage()).toPNG());
}
async function assertTurnTokens(tokens: number) {
  assert.equal(await js("document.querySelectorAll('.turn-usage-total').length > 0 && [...document.querySelectorAll('.turn-usage-total')].at(-1).textContent"), String(tokens));
}

void app.whenReady().then(async () => {
  const results: string[] = [];
  try {
    await mkdir(evidence, { recursive: true });
    const project = join(profile!, "project");
    await mkdir(project);
    await writeFile(join(project, "README.md"), "Read Turn fixture file\n");
    host = await startHost(profile!);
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
    const stale = await js<{ ok: boolean }>(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.toolResolvePermission)},{requestId:${JSON.stringify(cancelledRequest)},decision:'allow-session'})`);
    assert.equal(stale.ok, false);
    const older = await js<{ ok: boolean }>(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.toolResolvePermission)},{requestId:${JSON.stringify(oldRequest)},decision:'allow-once'})`);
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
    assert.equal(await js("typeof window.piDesktop.channels"), "object");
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
    const unavailable = await js<{ ok: boolean }>(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.sessionGet)},{id:${JSON.stringify(interruptedId)}})`);
    assert.equal(unavailable.ok, false);
    await adapter!.dispose();
    host = await startHost(profile!);
    await host.client.handshake("electron-main");
    registerAdapter();
    await reload();
    await until(`document.querySelector('#outcome').textContent==='interrupted' && !readTurnProbe().running && readTurnProbe().permissions.length===0`);
    const disconnectedApproval = await js<{ ok: boolean }>(`window.piDesktop.invoke(${JSON.stringify(IPC.invoke.toolResolvePermission)},{requestId:${JSON.stringify(disconnectedRequest)},decision:'allow-once'})`);
    assert.equal(disconnectedApproval.ok, false);
    const recovered = await host.client.getSnapshot(allowedId);
    assert.deepEqual(recovered.session.messagesJson, (await host.client.getSession(allowedId)).messagesJson);
    await screenshot("host-restarted");
    results.push("Host disconnect fails closed; restart Snapshot fences interrupted Turn, restores durable history and rejects stale approval");
    await writeFile(join(evidence, "results.json"), JSON.stringify({ results, profile: "temporary", provider: "loopback SSE fixture", status: "PASS" }, null, 2));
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
