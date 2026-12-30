import { readMainModule, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sidecarSource = await readFile(
  new URL("../../../packages/host-runtime/src/agent-sidecar.ts", import.meta.url),
  "utf8",
);
const runtimeSidecarSource = await readFile(
  new URL("../electron/main/runtime/sidecar.ts", import.meta.url),
  "utf8",
);
const localHostProcessSource = await readFile(
  new URL("../electron/main/node-host-process.ts", import.meta.url),
  "utf8",
);
const mainSource = await readMainSource();
const plansSource = await readMainModule("runtime/plans.ts");
const shutdownModuleSource = await readMainModule("bootstrap/shutdown.ts");
const mainIndexSource = await readMainModule("index.ts");
const runtimeSource = (
  await Promise.all([
    readFile(
      new URL("../../../packages/agent-runtime/src/runtime.ts", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../../../packages/agent-runtime/src/runtime-tool-executor.ts", import.meta.url),
      "utf8",
    ),
  ])
).join("\n");
const toolShapingSource = await readFile(
  new URL("../../../packages/agent-runtime/src/tool-call-shaping.ts", import.meta.url),
  "utf8",
);
const rpcTimeoutSource = await readFile(
  new URL("../../../packages/shared/src/rpc-timeouts.ts", import.meta.url),
  "utf8",
);
const agentSidecarEntrySource = await readFile(
  new URL("../../../packages/agent-runtime/src/sidecar.ts", import.meta.url),
  "utf8",
);
const codexImporterSource = await readFile(
  new URL("../resources/plugins/loom.agent-migration/lib/sessions.js", import.meta.url),
  "utf8",
);
const apiSource = await readFile(
  new URL("../src/lib/api.ts", import.meta.url),
  "utf8",
);

test("remaining stdio RPC readers split frames on LF only", () => {
  for (const [name, source] of [
    ["agent-sidecar", sidecarSource],
    ["runtime sidecar", agentSidecarEntrySource],
    ["codex importer", codexImporterSource],
  ]) {
    assert.match(source, /readNdjsonLines/, `${name} must use LF NDJSON framing`);
    assert.doesNotMatch(
      source,
      /from ["']node:readline["']/,
      `${name} must not use readline`,
    );
    assert.doesNotMatch(
      source,
      /createInterface/,
      `${name} must not call createInterface`,
    );
  }
});

test("sidecar detaches host listeners and gates every child write", () => {
  assert.match(sidecarSource, /private closeTransport\(error: Error\)/);
  assert.match(sidecarSource, /unsubscribeHostExit/);
  assert.match(sidecarSource, /private writeToChild\(payload: string\)/);
  assert.match(sidecarSource, /private localToolTimers = new Set/);
  assert.match(sidecarSource, /this\.localToolTimers\.clear\(\)/);
  assert.match(sidecarSource, /this\.child\.stdin\.destroyed/);
  assert.doesNotMatch(
    sidecarSource.replace(/private writeToChild\([\s\S]*?\n  \}/, ""),
    /this\.child\.stdin\.write\(/,
  );
});

test("tool diagnostics emit one bounded outcome instead of start/end spam", () => {
  assert.match(runtimeSidecarSource, /summarizeToolResult/);
  assert.match(runtimeSidecarSource, /tool execution completed/);
  assert.match(runtimeSidecarSource, /tool execution failed/);
  assert.match(runtimeSidecarSource, /tool execution interrupted/);
  assert.doesNotMatch(runtimeSidecarSource, /logger\.app\([\s\S]*?"tool start"/);
  assert.doesNotMatch(runtimeSidecarSource, /logger\.app\([\s\S]*?"tool end"/);
});

test("Local Host starts with bootstrap authentication and bounded child shutdown", () => {
  assert.match(localHostProcessSource, /type: "bootstrap",\s*authToken/);
  assert.match(localHostProcessSource, /client\.handshake\("electron-main", "loom-node-host"\)/);
  const disposeSource = localHostProcessSource.slice(localHostProcessSource.indexOf("async dispose()"));
  assert.match(disposeSource, /child\.postMessage\(\{ type: "shutdown" \}\)/);
  assert.match(disposeSource, /waitForChildExit[\s\S]*?2_000/);
  assert.match(disposeSource, /process\.kill\(pid, "SIGKILL"\)/);
  assert.match(disposeSource, /waitForChildExit[\s\S]*?500/);
});

test("Bash execution remains bounded while permission transport has no deadline", () => {
  assert.match(runtimeSource, /DEFAULT_COMMAND_TIMEOUT_MS/);
  assert.match(toolShapingSource, /defaults to a 60-second timeout/);
  // Bash may carry additive options after its timeout. Runtime tests exercise
  // the default and override values at the tools.execute boundary.
  assert.match(runtimeSource, /\btimeoutMs,/);
  assert.doesNotMatch(rpcTimeoutSource, /DEFAULT_BASH_RPC_TIMEOUT_MS/);
  // A tool relay carries its own budget; the transport must not cut it with the
  // flat default.
  assert.match(
    rpcTimeoutSource,
    /if \(method === "tools\.execute"\) return undefined/,
  );
});

test("turn ownership and execution queue wake only after durable turn settlement", () => {
  const finishStart = plansSource.indexOf("function finishTurn(");
  const finishEnd = plansSource.indexOf("async function finishApprovedExecution(", finishStart);
  const finishSource = plansSource.slice(finishStart, finishEnd);

  // The claim is addressed by the turn, not by the session alone: a late
  // terminal event for an older turn must not join or release a newer turn's
  // record, and the busy check can still find a session's records by prefix.
  assert.match(plansSource, /const finalizationKey = planSubmissionTurnKey\(id, turnId\)/);
  assert.match(plansSource, /turnFinalizations\.get\(finalizationKey\)/);
  assert.match(plansSource, /turnFinalizations\.set\(finalizationKey, finalization\)/);
  assert.match(finishSource, /await runtimeState\.host\.call<[\s\S]*?\("session\.endTurn"/);
  assert.ok(
    finishSource.indexOf('"session.endTurn"') <
      finishSource.lastIndexOf("activeTurns.delete"),
    "local session ownership must remain until session.endTurn settles",
  );
  assert.match(finishSource, /for \(const resolve of waiters\) resolve\(\)/);
});

test("late tool metadata cleanup is scoped to the turn that started the call", () => {
  const finishStart = mainSource.indexOf("function finishTurn(");
  const finishEnd = mainSource.indexOf("function isRecord", finishStart);
  const finishSource = mainSource.slice(finishStart, finishEnd);

  assert.match(mainSource, /turnId\?: string;/);
  assert.match(mainSource, /turnId: envelope\.turnId \?\? turnId/);
  assert.match(
    finishSource,
    /key\.startsWith\(toolPrefix\) && call\.turnId === turnId/,
  );
  assert.match(
    mainSource,
    /turnId: started\?\.turnId \?\? envelope\.turnId \?\? turnId/,
  );
  assert.match(
    mainSource,
    /event: \{ type: "message_end", message: persistedMessage \}/,
  );
});

test("app quit waits for one idempotent teardown before allowing the follow-up quit", () => {
  const shutdownSource = shutdownModuleSource.slice(
    shutdownModuleSource.indexOf('app.on("before-quit"'),
  );

  assert.match(shutdownModuleSource, /shutdownComplete: boolean/);
  assert.match(shutdownModuleSource, /shutdownPromise: Promise<void> \| null/);
  assert.match(shutdownSource, /if \(state\.shutdownComplete\) return/);
  assert.match(shutdownSource, /event\.preventDefault\(\)/);
  assert.match(shutdownSource, /if \(state\.shutdownPromise \|\| quitConfirmationPending\) return/);
  assert.ok(
    shutdownSource.indexOf('logger.app("lifecycle", "info", "app shutdown")') <
      shutdownSource.indexOf("await settleRunningTurnsForQuit("),
    "the confirmed shutdown boundary must be logged before awaited cleanup",
  );
  assert.ok(
    shutdownSource.indexOf("event.preventDefault()") <
      shutdownSource.indexOf("if (state.shutdownPromise || quitConfirmationPending) return"),
    "the first quit must be prevented before the idempotence guard returns",
  );
  // Panel windows and docked views are the only pages that call the host and the
  // plugin runtime over the panel bridge. Their pages are gone before either
  // stops: a call a page already sent while its surface was closing is otherwise
  // answered by a runtime that is already shutting down, and is reported as a
  // bridge failure nobody can act on.
  assert.ok(
    shutdownSource.indexOf("await pluginSurfacesShutdown") <
      shutdownSource.indexOf("getHost()?.dispose()"),
    "panel and view pages must be gone before the host stops",
  );
  assert.ok(
    shutdownSource.indexOf("await pluginSurfacesShutdown") <
      shutdownSource.indexOf("plugins.disposeAll()"),
    "no panel page may still call a plugin runtime that is stopping",
  );
  assert.match(shutdownSource, /await hostShutdown/);
  assert.match(
    shutdownSource,
    /await Promise\.allSettled\(\[\s*pluginShutdown,\s*sidecarShutdown,\s*mcpShutdown,\s*\]\)/,
  );
  const releaseQuit = shutdownSource.match(
    /const releaseQuit = \(\) => \{[\s\S]*?shutdownComplete = true;[\s\S]*?app\.quit\(\);[\s\S]*?\};/,
  );
  assert.ok(
    releaseQuit,
    "the follow-up quit must run only after shutdownComplete is set",
  );
  assert.match(shutdownSource, /void state\.shutdownPromise\.then\(releaseQuit, releaseQuit\)/);
});

test("settings writes validate without applying read defaults", () => {
  assert.match(mainSource, /validateSettingsWrite\(settings\)/);
  assert.match(mainSource, /host\.call(?:<AppSettings>)?\("settings\.set", validatedSettings\)/);
  assert.doesNotMatch(mainSource, /host\.call\("settings\.set", normalizedSettings\)/);
  assert.match(apiSource, /export function validateSettingsWrite/);
  assert.match(apiSource, /invoke\(IPC\.invoke\.settingsSet, validateSettingsWrite\(settings\)\)/);
  assert.match(mainSource, /hasOwnProperty\.call\(value, "defaultCommandShell"\)/);
  assert.match(mainSource, /COMMAND_SHELL_INVALID/);
  assert.match(apiSource, /hasOwnProperty\.call\(value, "defaultCommandShell"\)/);
  assert.match(apiSource, /normalizeLargePasteThreshold/);
  assert.match(apiSource, /hasOwnProperty\.call\(value, "largePasteThreshold"\)/);
  assert.match(apiSource, /resolveFontScale/);
  assert.match(apiSource, /hasOwnProperty\.call\(value, "fontScale"\)/);
  assert.doesNotMatch(mainSource, /planApprovalPermissionMode/);
  assert.doesNotMatch(apiSource, /planApprovalPermissionMode/);
});

test("renderer notification drops silently when the render frame is disposed", () => {
  const sendStart = mainIndexSource.indexOf("function sendToRenderer(");
  const sendEnd = mainIndexSource.indexOf(
    "function resetMenuRendererReady",
    sendStart,
  );
  const sendSource = mainIndexSource.slice(sendStart, sendEnd);
  assert.ok(sendSource.includes("window.webContents.send(channel, payload)"));
  assert.ok(sendSource.includes("try {"));
  assert.ok(sendSource.includes("} catch {"));
  // A disposed frame during teardown is routine; logging it as an error would
  // spam the same line on every sidecar crash while the window is closed.
  assert.ok(
    !sendSource.includes("console.error") && !sendSource.includes("console.warn"),
    "disposed-frame sends are dropped silently",
  );
});

test("sidecar crash reports carry the last stderr lines", () => {
  assert.match(sidecarSource, /SIDECAR_STDERR_TAIL_LINES/);
  assert.match(sidecarSource, /private stderrTail/);
  assert.ok(
    sidecarSource.includes("h({ ...info, stderrTail })"),
    "exit handlers receive the stderr tail",
  );
  assert.ok(
    sidecarSource.includes("this.stderrTail.slice()"),
    "stderr tail is snapshotted at exit",
  );
  assert.match(mainSource, /agent sidecar exited unexpectedly/);
  assert.ok(
    mainSource.includes("stderrTail,"),
    "crash log carries the tail",
  );
  // The crash kind is classified once from the tail and reaches both the
  // settlement code and the log line, so an OOM death never reads as an
  assert.match(runtimeSidecarSource, /classifySidecarCrash\(stderrTail\)/);
  assert.match(runtimeSidecarSource, /sidecarCrashErrorCode\(crash\.kind\)/);
  assert.match(runtimeSidecarSource, /crashKind: crash\.kind/);
  assert.ok(
    runtimeSidecarSource.includes(
      "settleCrashedSession(sessionId, crashedTurnId, crashErrorCode)",
    ),
    "the owning turn settles with the classified code",
  );
  assert.doesNotMatch(runtimeSidecarSource, /finishTurn\([^)]*"PLAN_APPROVAL_INTERRUPTED"/);
  assert.match(
    runtimeSidecarSource,
    /finishTurn\(sessionId, "aborted", errorCode, \{/,
  );
});
