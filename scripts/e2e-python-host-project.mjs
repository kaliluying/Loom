#!/usr/bin/env node
/* The real ProjectsPage is driven through a small Main -> Python Host adapter. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const electronBinary = process.env.PI_DESKTOP_ELECTRON_BIN ?? resolveElectronBinary(root).electronBinary;
const python = process.env.PI_PYTHON_HOST_PYTHON ?? join(root, "apps/python-host/.venv/bin/python");
const clientPath = resolve("apps/desktop/out/main/python-host-client.js");
const protoPath = resolve("packages/host-protocol/proto/agent_host/v1/host.proto");
const temp = await mkdtemp(join(tmpdir(), "pi-python-project-"));
const projectRoot = join(temp, "project");
const memberRoot = join(temp, "assets");
const removableRoot = join(temp, "docs");
const foreignRoot = join(temp, "foreign");
const activeRoot = join(temp, "active");
const activeMemberRoot = join(temp, "active-member");
await Promise.all([
  mkdir(projectRoot), mkdir(memberRoot), mkdir(removableRoot), mkdir(foreignRoot),
  mkdir(activeRoot), mkdir(activeMemberRoot),
]);
await Promise.all([
  writeFile(join(memberRoot, "private.txt"), "same-group private\n"),
  writeFile(join(foreignRoot, "private.txt"), "foreign private\n"),
]);

const renderer = join(temp, "renderer.js");
await build({
  entryPoints: [join(root, "scripts/e2e/python-host-project.tsx")],
  outfile: renderer,
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
    react: join(root, "apps/desktop/node_modules/react"),
    "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
  },
  nodePaths: [join(root, "apps/desktop/node_modules")],
});
const styles = ["tokens", "base", "ui-kit", "overlays", "settings", "projects", "project-create-dialog"];
await writeFile(
  join(temp, "styles.css"),
  (await Promise.all(styles.map((name) => readFile(join(root, `apps/desktop/src/styles/${name}.css`), "utf8")))).join("\n")
    .replace(/@theme(?: inline)?/g, ":root") +
    "\nbody { margin: 0; background: #f7f7f7; }\n.fixture-page { padding: 120px 60px 30px; height: 100vh; overflow: auto; }\n.fixture-controls { position: fixed; z-index: 2147483647; inset: 0 0 auto; display: flex; align-items: center; gap: 18px; padding: 14px 24px; background: #171717; color: white; font: 13px system-ui; }\n.fixture-controls button { background: white; color: #171717; padding: 8px 12px; border-radius: 6px; }\n.fixture-controls small { margin-left: auto; color: #ccc; }\n",
);
const config = { primaryPath: resolve(projectRoot), memberPath: resolve(memberRoot), removablePath: resolve(removableRoot) };
await writeFile(join(temp, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:"><link rel="stylesheet" href="styles.css"><body><div id="root"></div><script>window.__pythonProjectConfig=${JSON.stringify(config)}</script><script type="module" src="renderer.js"></script></body></html>`);
await writeFile(join(temp, "preload.cjs"), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('piDesktop',{invoke:(channel,...args)=>ipcRenderer.invoke(channel,...args)});`);
const mainSource = `
const {app,BrowserWindow,ipcMain}=require('electron');
const grpc=require('@grpc/grpc-js');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {pathToFileURL}=require('node:url');
app.setPath('userData',path.join(__dirname,'profile'));
const projectRoot=${JSON.stringify(config.primaryPath)};
const memberRoot=${JSON.stringify(config.memberPath)};
const removableRoot=${JSON.stringify(config.removablePath)};
const python=${JSON.stringify(python)};
const protoPath=${JSON.stringify(protoPath)};
const clientPath=${JSON.stringify(clientPath)};
const root=${JSON.stringify(root)};
let activePath=null;
let child;
let host;
function ok(data){return {ok:true,data};}
async function expectRpcFailure(label, operation, status){
  try { await operation(); throw new Error(label+' unexpectedly succeeded'); }
  catch(error){
    if(error?.code!==status) throw new Error(label+' returned unexpected status '+String(error?.code));
    console.log('PYTHON_PROJECT_EXPECTED '+JSON.stringify({label,status}));
  }
}
async function startHost(seed=false){
  const authToken=randomBytes(32).toString('hex');
  child=spawn(python,['-m','pi_host.server','--socket',path.join(__dirname,'host.sock'),'--db',path.join(__dirname,'host.sqlite')],{cwd:path.join(root,'apps/python-host'),stdio:['pipe','ignore','pipe']});
  child.stdin.end(authToken+'\\n');
  const module=await import(pathToFileURL(clientPath).href);
  host=new module.PythonHostClient({socketPath:path.join(__dirname,'host.sock'),authToken,protoPath});
  await host.connect();
  await host.handshake('electron-main');
  console.log('PYTHON_PROJECT_MAIN_HOST_CONNECTED');
  if(seed){
    const created=await host.createProjectGroup('Python project',[projectRoot,memberRoot,removableRoot]);
    console.log('PYTHON_PROJECT_HOST_RPC '+JSON.stringify({method:'project.group.create',groupId:created.group.id}));
    await expectRpcFailure('invalid root',()=>host.createProjectGroup('Invalid project',[path.join(root,'missing-root')]),grpc.status.INVALID_ARGUMENT);
    const session=await host.createSession(projectRoot,'scope check');
    await host.grantCapability(session.id,projectRoot);
    await expectRpcFailure('same-group Read scope',()=>host.executeRead(session.id,'same-group','${memberRoot}/private.txt','same-group'),grpc.status.PERMISSION_DENIED);
    await expectRpcFailure('cross-project Read scope',()=>host.executeRead(session.id,'cross-project','${foreignRoot}/private.txt','cross-project'),grpc.status.PERMISSION_DENIED);
    const active=await host.createProjectGroup('Active operation',[activeRoot,activeMemberRoot]);
    const activeSession=await host.createSession(activeRoot,'active root');
    await expectRpcFailure('active root detach',()=>host.updateProjectGroup(active.group.id,'Active operation',[activeMemberRoot],activeMemberRoot),grpc.status.FAILED_PRECONDITION);
  }
}
function register(channel,fn){ipcMain.handle(channel,async(...args)=>{try{return ok(await fn(...args));}catch(error){return {ok:false,error:{code:'INTERNAL',message:String(error?.message??error)}};}});}
register('pi-desktop/project-group/list',async()=>host.listProjectGroups());
register('pi-desktop/project-group/update',async(_event,input)=>{const result=await host.updateProjectGroup(input.groupId,input.name,input.folders,input.primary);console.log('PYTHON_PROJECT_HOST_RPC '+JSON.stringify({method:'project.group.update',groupId:result.group.id}));return result;});
register('pi-desktop/project/set',async(_event,pathValue)=>{const groups=(await host.listProjectGroups()).groups;const path=pathValue.trim();const group=groups.find((item)=>item.roots.some((root)=>root.path===path));if(!group)throw new Error('project not found');activePath=path;return {workspace:{path,name:group.name}};});
register('pi-desktop/project/get',async()=>({workspace:activePath?{path:activePath,name:'Python project edited'}:null}));
register('pi-desktop/project-group/memory/get',async(_event,input)=>host.getProjectGroupMemory(input.groupId));
register('pi-desktop/project-group/instructions/get',async(_event,input)=>host.getProjectGroupInstructions(input.groupId));
app.whenReady().then(async()=>{try{await startHost(true);const win=new BrowserWindow({title:'Python project integration',width:1280,height:900,show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});win.webContents.on('console-message',(_event,_level,message)=>console.error(message));await win.loadFile(path.join(__dirname,'index.html'));const result=await win.webContents.executeJavaScript('projectEditProbe()');console.log('PYTHON_PROJECT_PROBE '+JSON.stringify(result));if(!result.ok)throw new Error('project probe failed');const groups=await host.listProjectGroups();const edited=groups.groups.find((group)=>group.roots.some((root)=>root.path===memberRoot||root.path===projectRoot));if(!edited||edited.roots.length!==2)throw new Error('unexpected root count after UI edit');host.close();child.kill('SIGTERM');await new Promise((resolve)=>child.once('close',resolve));child=undefined;host=undefined;await startHost();const reopened=await host.listProjectGroups();const reopenedEdited=reopened.groups.find((group)=>group.id===edited.id);if(!reopenedEdited||reopenedEdited.id!==edited.id||reopenedEdited.roots.length!==2)throw new Error('project identity did not survive Host restart');console.log('PYTHON_PROJECT_REOPEN '+JSON.stringify({groupId:reopenedEdited.id,rootCount:reopenedEdited.roots.length}));host.close();child.kill('SIGTERM');app.exit(0);}catch(error){console.error(error?.stack??String(error));host?.close();child?.kill('SIGTERM');app.exit(1);}});
`;
await writeFile(join(temp, "main.cjs"), mainSource);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const childProcess = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
for (const stream of [childProcess.stdout, childProcess.stderr]) stream.on("data", (data) => { output += data; process.stdout.write(data); });
const code = await new Promise((resolveExit, reject) => { childProcess.once("error", reject); childProcess.once("close", resolveExit); });
try {
  assert.equal(code, 0, output.slice(-6000));
  assert.match(output, /PYTHON_PROJECT_MAIN_HOST_CONNECTED/);
  assert.match(output, /PYTHON_PROJECT_HOST_RPC/);
  assert.match(output, /invalid root/);
  assert.match(output, /same-group Read scope/);
  assert.match(output, /cross-project Read scope/);
  assert.match(output, /active root detach/);
  assert.match(output, /PYTHON_PROJECT_REOPEN/);
} finally {
  await rm(temp, { recursive: true, force: true });
}
