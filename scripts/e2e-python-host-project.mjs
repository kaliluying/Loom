#!/usr/bin/env node
/* The real ProjectsPage is driven through production Main IPC and Python Host routing. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";
import { IPC } from "../packages/shared/dist/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const grpcModule = require.resolve("@grpc/grpc-js");
const electronBinary = process.env.PI_DESKTOP_ELECTRON_BIN ?? resolveElectronBinary(root).electronBinary;
const python = process.env.PI_PYTHON_HOST_PYTHON ?? join(root, "apps/python-host/.venv/bin/python");
const protoPath = resolve("packages/host-protocol/proto/agent_host/v1/host.proto");
const temp = await mkdtemp(join(tmpdir(), "pi-python-project-"));
const evidence = resolve(".scratch/python-host-agent-foundation/evidence/ticket-21");
await mkdir(evidence, { recursive: true });
await symlink(join(root, "apps/desktop/node_modules"), join(temp, "node_modules"), "dir");
const clientPath = join(temp, "python-host-client.cjs");
const projectGroupHostPath = join(temp, "project-group-host.cjs");
const workspaceIpcPath = join(temp, "workspace-ipc.mjs");
const projectRoot = join(temp, "project");
const memberRoot = join(temp, "assets");
const removableRoot = join(temp, "docs");
const foreignRoot = join(temp, "foreign");
const createdRoot = join(temp, "created");
const activeRoot = join(temp, "active");
const activeMemberRoot = join(temp, "active-member");
await Promise.all([
  mkdir(projectRoot), mkdir(memberRoot), mkdir(removableRoot), mkdir(foreignRoot),
  mkdir(createdRoot), mkdir(activeRoot), mkdir(activeMemberRoot),
]);
await Promise.all([
  writeFile(join(memberRoot, "private.txt"), "same-group private\n"),
  writeFile(join(foreignRoot, "private.txt"), "foreign private\n"),
]);

await build({
  entryPoints: [resolve("apps/desktop/electron/main/python-host-client.ts")],
  outfile: clientPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  nodePaths: [join(root, "apps/desktop/node_modules")],
});
await build({
  entryPoints: [resolve("apps/desktop/electron/main/project-group-host.ts")],
  outfile: projectGroupHostPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  nodePaths: [join(root, "apps/desktop/node_modules")],
});
await build({
  entryPoints: [resolve("apps/desktop/electron/main/ipc/workspace-ipc.ts")],
  outfile: workspaceIpcPath,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  nodePaths: [join(root, "apps/desktop/node_modules")],
});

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
const config = { groupId: "migrated-project", primaryPath: realpathSync(projectRoot), memberPath: realpathSync(memberRoot), removablePath: realpathSync(removableRoot), createdPath: realpathSync(createdRoot), missingPath: join(temp, "missing-created-root") };
await writeFile(join(temp, "config.js"), `window.__pythonProjectConfig=${JSON.stringify(config)};`);
await writeFile(join(temp, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:"><link rel="stylesheet" href="styles.css"><body><div id="root"></div><script src="config.js"></script><script type="module" src="renderer.js"></script></body></html>`);
await writeFile(join(temp, "preload.cjs"), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('piDesktop',{invoke:(channel,...args)=>ipcRenderer.invoke(channel,...args)});`);
const mainSource = `
const {app,BrowserWindow,ipcMain}=require('electron');
const IPC=${JSON.stringify({ invoke: { appGetOnboarding: IPC.invoke.appGetOnboarding } })};
const grpc=require(${JSON.stringify(grpcModule)});
const path=require('node:path');
const {spawn}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {pathToFileURL}=require('node:url');
const {ProjectGroupHost}=require(${JSON.stringify(projectGroupHostPath)});
app.setPath('userData',path.join(__dirname,'profile'));
const projectRoot=${JSON.stringify(config.primaryPath)};
const memberRoot=${JSON.stringify(config.memberPath)};
const removableRoot=${JSON.stringify(config.removablePath)};
const createdRoot=${JSON.stringify(config.createdPath)};
const activeRoot=${JSON.stringify(resolve(activeRoot))};
const activeMemberRoot=${JSON.stringify(resolve(activeMemberRoot))};
const python=${JSON.stringify(python)};
const protoPath=${JSON.stringify(protoPath)};
const clientPath=${JSON.stringify(clientPath)};
const workspaceIpcPath=${JSON.stringify(workspaceIpcPath)};
const root=${JSON.stringify(root)};
const evidence=${JSON.stringify(evidence)};
let activePath=null;
let child;
let host;
let projectGroupHost;
let mainWindow;
let scopeSession;
// The native chooser is an external UI boundary; keep project IPC and stores real.
require('electron').dialog.showOpenDialog=async()=>({canceled:false,filePaths:[createdRoot]});
const rustGroups=[
  {id:'migrated-project',name:'Python project',primaryPath:projectRoot,roots:[projectRoot,memberRoot,removableRoot].map((path,position)=>({path,name:path.split('/').at(-1),position})),createdAt:1,updatedAt:1,pinned:false,lastOpenedAt:0,legacy:false,detachedPaths:[]},
  {id:'active-project',name:'Active operation',primaryPath:activeRoot,roots:[activeRoot,activeMemberRoot].map((path,position)=>({path,name:path.split('/').at(-1),position})),createdAt:1,updatedAt:1,pinned:false,lastOpenedAt:0,legacy:false,detachedPaths:[]},
];
const rustHost={
  isAvailable:()=>true,
  async call(method,params){
    if(method==='project.groups.list')return {groups:rustGroups};
    if(method==='session.list')return {sessions:[{projectPath:activeRoot}]};
    if(method==='project.group.memory.get')return {memory:{content:'Imported project memory',entries:[],updatedAt:1}};
    if(method==='project.group.instructions.get')return {content:'Imported project instructions'};
    if(method==='projects.list')return {projects:rustGroups.flatMap(group=>group.roots.map(item=>({path:item.path})))};
    if(method==='workspace.get')return {workspace:activePath?{path:activePath,name:'Python project edited'}:null};
    if(method==='workspace.set'){activePath=params?.path??null;return {workspace:activePath?{path:activePath,name:'Python project edited'}:null};}
    return {};
  },
};
function ok(data){return {ok:true,data};}
function wrapError(error){return {ok:false,error:{code:error?.errorCode??error?.code??'INTERNAL',message:String(error?.message??error)}};}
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
  projectGroupHost=new ProjectGroupHost(rustHost,host);
  await projectGroupHost.migrateFromRust();
  console.log('PYTHON_PROJECT_MAIN_HOST_CONNECTED');
  if(seed){
    await expectRpcFailure('invalid root',()=>host.createProjectGroup('Invalid project',[path.join(root,'missing-root')]),grpc.status.INVALID_ARGUMENT);
    scopeSession=await host.createSession(projectRoot,'scope check');
    await host.grantCapability(scopeSession.id,projectRoot);
    await host.beginTurn(scopeSession.id,1,'project-acceptance');
    await expectRpcFailure('same-group Read scope',()=>host.executeRead(scopeSession.id,'same-group','${memberRoot}/private.txt','same-group'),grpc.status.PERMISSION_DENIED);
    await expectRpcFailure('cross-project Read scope',()=>host.executeRead(scopeSession.id,'cross-project','${foreignRoot}/private.txt','cross-project'),grpc.status.PERMISSION_DENIED);
    const activeSession=await host.createSession(activeRoot,'active root');
    await expectRpcFailure('active root detach',()=>projectGroupHost.call('project.group.update',{groupId:'active-project',name:'Active operation',folders:[activeMemberRoot],primary:activeMemberRoot}),grpc.status.FAILED_PRECONDITION);
    console.log('PYTHON_PROJECT_HOST_RPC '+JSON.stringify({method:'project.groups.import',groupId:'migrated-project'}));
  }
}
async function registerProductionWorkspaceIpc(){
  const {registerWorkspaceIpc}=await import(pathToFileURL(workspaceIpcPath).href);
  const registrar={
    ipcMain,
    handle(channel,handler){ipcMain.handle(channel,async(_event,...args)=>{try{return ok(await handler(...args));}catch(error){return wrapError(error);}});},
    handleWithEvent(channel,handler){ipcMain.handle(channel,async(event,...args)=>{try{return ok(await handler(event,...args));}catch(error){return wrapError(error);}});},
    assertMainWindowSender(event){if(event.sender.id!==mainWindow?.webContents.id)throw Object.assign(new Error('renderer is not the main window'),{errorCode:'PERMISSION_DENIED'});},
  };
  registerWorkspaceIpc({registrar,getMainWindow:()=>mainWindow,getHost:()=>rustHost,getProjectGroupHost:()=>projectGroupHost,getSidecar:()=>null,dataDir:path.join(__dirname,'profile'),isDevelopmentBuild:true,plugins:{},browserHost:{},clipboardHistory:{},recordPastedClipboardFiles:()=>{},currentWorkspacePath:()=>activePath,setCurrentWorkspacePath:value=>{activePath=value;},withGitBranch:async value=>value,stripWinLongPrefix:value=>value});
  registrar.handle(IPC.invoke.appGetOnboarding,()=>({completed:true}));
  console.log('PYTHON_PROJECT_PRODUCTION_WORKSPACE_IPC_REGISTERED');
}
app.whenReady().then(async()=>{
  try{
    await startHost(true);
    mainWindow=new BrowserWindow({title:'Python project integration',width:1280,height:900,show:false,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});
    await registerProductionWorkspaceIpc();
    mainWindow.webContents.on('console-message',(_event,_level,message)=>console.error(message));
    await mainWindow.loadFile(path.join(__dirname,'index.html'));
    await mainWindow.webContents.executeJavaScript('pythonProjectReady');
    const result=await mainWindow.webContents.executeJavaScript('projectEditProbe()');
    console.log('PYTHON_PROJECT_PROBE '+JSON.stringify(result));
    if(!result.ok)throw new Error('project probe failed');
    const archived=await mainWindow.webContents.executeJavaScript('projectArchiveProbe(false)');
    if(!archived.archived||!archived.persisted)throw new Error('archive did not persist');
    require('node:fs').writeFileSync(path.join(evidence,'archived.png'),(await mainWindow.webContents.capturePage()).toPNG());
    const reloaded=new Promise(resolve=>mainWindow.webContents.once('did-finish-load',resolve));
    mainWindow.reload();
    await reloaded;
    await mainWindow.webContents.executeJavaScript('pythonProjectReady');
    const restored=await mainWindow.webContents.executeJavaScript('projectArchiveProbe(true)');
    if(restored.archived||!restored.persisted||restored.groupId!==archived.groupId)throw new Error('restore lost identity');
    require('node:fs').writeFileSync(path.join(evidence,'restored.png'),(await mainWindow.webContents.capturePage()).toPNG());
    console.log('PYTHON_PROJECT_ARCHIVE_RESTORE '+JSON.stringify({archived,restored,reloaded:true}));
    const groups=await host.listProjectGroups();
    const edited=groups.groups.find((group)=>group.roots.some((root)=>root.path===memberRoot||root.path===projectRoot));
    if(!edited||edited.roots.length!==2)throw new Error('unexpected root count after UI edit');
    const created=groups.groups.find((group)=>group.name==='Created through Main');
    if(!created||created.primaryPath!==createdRoot)throw new Error('project create did not reach Python Host');
    await expectRpcFailure('edited same-group Read scope',()=>host.executeRead(scopeSession.id,'edited-same','${memberRoot}/private.txt','edited-same'),grpc.status.PERMISSION_DENIED);
    await expectRpcFailure('edited cross-project Read scope',()=>host.executeRead(scopeSession.id,'edited-cross','${foreignRoot}/private.txt','edited-cross'),grpc.status.PERMISSION_DENIED);
    if((await host.getSession(scopeSession.id)).projectRoot!==projectRoot)throw new Error('edit moved Session workspace');
    if(!(await host.getSnapshot(scopeSession.id)).turns.some(turn=>turn.status==='running'))throw new Error('edit displaced active Turn');
    host.close();
    child.kill('SIGTERM');
    await new Promise((resolve)=>child.once('close',resolve));
    child=undefined;
    host=undefined;
    await startHost();
    const reopened=await host.listProjectGroups();
    const reopenedEdited=reopened.groups.find((group)=>group.id===edited.id);
    const reopenedCreated=reopened.groups.find((group)=>group.id===created.id);
    if(!reopenedEdited||reopenedEdited.id!==edited.id||reopenedEdited.roots.length!==2)throw new Error('project identity did not survive Host restart');
    if(!reopenedCreated||reopenedCreated.id!==created.id)throw new Error('created project did not survive Host restart');
    if(reopenedEdited.name!=='Python project edited'||reopenedEdited.primaryPath!==memberRoot||JSON.stringify(reopenedEdited.roots)!==JSON.stringify(edited.roots))throw new Error('restart lost primary, name or root order');
    const memory=await host.getProjectGroupMemory(edited.id);
    const instructions=await host.getProjectGroupInstructions(edited.id);
    if(memory.memory.entries?.[0]?.content!=='Updated project memory'||instructions.content!=='Updated project instructions')throw new Error('restart lost updated settings');
    console.log('PYTHON_PROJECT_REOPEN '+JSON.stringify({groupId:reopenedEdited.id,rootCount:reopenedEdited.roots.length,createdGroupId:reopenedCreated.id}));
    if(process.env.PI_PYTHON_PROJECT_MANUAL==='1'){
      mainWindow.show();
      mainWindow.once('closed',()=>{host.close();child.kill('SIGTERM');app.quit();});
      return;
    }
    host.close();
    child.kill('SIGTERM');
    app.exit(0);
  }catch(error){
    console.error(error?.stack??String(error));
    host?.close();
    child?.kill('SIGTERM');
    app.exit(1);
  }
});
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
  assert.match(output, /PYTHON_PROJECT_PRODUCTION_WORKSPACE_IPC_REGISTERED/);
  assert.match(output, /PYTHON_PROJECT_HOST_RPC/);
  assert.match(output, /invalid root/);
  assert.match(output, /same-group Read scope/);
  assert.match(output, /cross-project Read scope/);
  assert.match(output, /active root detach/);
  assert.match(output, /PYTHON_PROJECT_REOPEN/);
  assert.match(output, /PYTHON_PROJECT_ARCHIVE_RESTORE/);
} finally {
  await rm(temp, { recursive: true, force: true });
}
