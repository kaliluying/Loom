import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { NodeHostStore, beginTurn, createSession, resolveRipgrepBinary, startNodeHostServer } from "../dist/index.js";
import {
  executeWorkspaceSearch,
  invalidateWorkspaceSearchIndex,
  isSensitivePath,
} from "../dist/workspace-search.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PROTO_PATH = resolve(REPO_ROOT, "packages/host-protocol/proto/agent_host/v1/host.proto");

function callRpc(client, method, request, metadata) {
  return new Promise((resolveCall, rejectCall) => {
    client[method](request, metadata, { deadline: new Date(Date.now() + 8_000) }, (error, response) => {
      if (error) rejectCall(error);
      else resolveCall(response);
    });
  });
}

function authMeta(token) {
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  return metadata;
}

function createRawHostClient(socketPath, interceptors = []) {
  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const HostControl = grpc.loadPackageDefinition(packageDefinition).agent_host.v1.HostControl;
  return new HostControl(`unix://${socketPath}`, grpc.credentials.createInsecure(), { interceptors });
}

function hashlineTag(text) {
  const normalized = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[ \t\r]+$/g, "")).join("\n");
  return createHash("sha256").update(normalized).digest().subarray(-2).toString("hex").toUpperCase();
}

test("ExecuteTool dispatches Glob and Grep beside Read and enforces lease and grant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nh-workspace-search-"));
  chmodSync(dir, 0o700);
  const workspace = join(dir, "project");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "literal+name.ts"), "Needle here\nsecond line\n");
  writeFileSync(join(workspace, "literal+name.txt"), "Needle text\n");
  writeFileSync(join(workspace, "other.ts"), "needle elsewhere\n");
  writeFileSync(join(workspace, "UPPER.TS"), "case-sensitive match\n");
  mkdirSync(join(workspace, "src"));
  writeFileSync(join(workspace, "src", "nested.ts"), "Needle nested\n");
  symlinkSync(join(workspace, "src"), join(workspace, "alias-src"));
  const outside = join(dir, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(workspace, "escape"));
  writeFileSync(join(workspace, ".env.example"), "documented config\n");
  writeFileSync(join(workspace, ".env.production"), "private config\n");
  mkdirSync(join(workspace, "node_modules", "fixture"), { recursive: true });
  writeFileSync(join(workspace, "node_modules", "fixture", "visible.ts"), "Scoped search\n");
  const token = randomBytes(32).toString("hex");
  const socketPath = join(dir, "host.sock");
  const dbPath = join(dir, "host.sqlite");
  let host;
  let client;
  let lossyClient;
  try {
    host = await startNodeHostServer({ socketPath, dbPath, authToken: token, protoPath: PROTO_PATH });
    client = createRawHostClient(socketPath);
    const metadata = authMeta(token);
    const grantedSession = await callRpc(client, "CreateSession", {
      projectRoot: workspace, title: "Granted search",
    }, metadata);
    const deniedSession = await callRpc(client, "CreateSession", {
      projectRoot: workspace, title: "Ungrant search",
    }, metadata);
    const grant = await callRpc(client, "GrantCapability", {
      sessionId: grantedSession.id,
      projectRoot: workspace,
      capability: "read",
      capabilityClass: "workspace.read",
    }, metadata);
    assert.equal(grant.sessionId, grantedSession.id);
    assert.equal(grant.capability, "read");
    assert.equal(grant.capabilityClass, "workspace.read");
    await callRpc(client, "GrantCapability", {
      sessionId: grantedSession.id, projectRoot: workspace,
      capability: "write", capabilityClass: "workspace.write",
    }, metadata);
    await callRpc(client, "GrantCapability", {
      sessionId: grantedSession.id, projectRoot: workspace,
      capability: "edit", capabilityClass: "workspace.edit",
    }, metadata);
    const admission = await callRpc(client, "BeginTurn", {
      sessionId: grantedSession.id,
      runtimeGeneration: 1,
      owner: "test-runtime",
    }, metadata);
    const deniedAdmission = await callRpc(client, "BeginTurn", {
      sessionId: deniedSession.id,
      runtimeGeneration: 1,
      owner: "test-runtime",
    }, metadata);
    const lease = {
      sessionId: grantedSession.id,
      turnId: admission.turnId,
      runtimeGeneration: admission.runtimeGeneration,
      owner: admission.owner,
      leaseToken: admission.leaseToken,
      principal: "agent-runtime",
    };

    const glob = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-1",
      argsJson: JSON.stringify({ pattern: "literal+name.ts" }),
    }, metadata);
    assert.equal(glob.status, "succeeded");
    assert.equal(glob.content[0].text, "literal+name.ts");

    const braceGlob = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-braces",
      argsJson: JSON.stringify({ pattern: "literal+name.{ts,txt}" }),
    }, metadata);
    assert.deepEqual(braceGlob.content[0].text.split("\n").sort(), ["literal+name.ts", "literal+name.txt"]);

    const globRootAndNested = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-recursive",
      argsJson: JSON.stringify({ pattern: "**/*" }),
    }, metadata);
    assert.deepEqual(globRootAndNested.content[0].text.split("\n").sort(), [
      ".env.example",
      "UPPER.TS",
      "literal+name.ts",
      "literal+name.txt",
      "other.ts",
      "src/nested.ts",
    ]);

    const caseSensitiveGlob = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-case-sensitive",
      argsJson: JSON.stringify({ pattern: "upper.ts" }),
    }, metadata);
    assert.equal(caseSensitiveGlob.content[0].text, "");

    const globDocumentedEnv = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-env-example",
      argsJson: JSON.stringify({ pattern: ".env.example" }),
    }, metadata);
    assert.equal(globDocumentedEnv.content[0].text, ".env.example");

    const scopedGlob = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-scoped-ignore",
      argsJson: JSON.stringify({ path: "node_modules", pattern: "**/*" }),
    }, metadata);
    assert.equal(scopedGlob.content[0].text, "node_modules/fixture/visible.ts");

    const internalSymlinkGlob = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Glob", toolCallId: "glob-internal-symlink",
      argsJson: JSON.stringify({ path: "alias-src", pattern: "nested.ts" }),
    }, metadata);
    assert.equal(internalSymlinkGlob.content[0].text, "src/nested.ts");

    const grep = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Grep", toolCallId: "grep-1",
      argsJson: JSON.stringify({ pattern: "Needle", include: "*.{ts,txt}" }),
    }, metadata);
    assert.equal(grep.status, "succeeded");
    assert.deepEqual(grep.content[0].text.split("\n").sort(), [
      "literal+name.ts:1:Needle here",
      "literal+name.txt:1:Needle text",
      "src/nested.ts:1:Needle nested",
    ]);

    const scopedGrep = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Grep", toolCallId: "grep-scoped-ignore",
      argsJson: JSON.stringify({ path: "node_modules", pattern: "Scoped", include: "**/*.ts" }),
    }, metadata);
    assert.equal(scopedGrep.content[0].text, "node_modules/fixture/visible.ts:1:Scoped search");

    for (const toolName of ["Glob", "Grep"]) {
      await assert.rejects(callRpc(client, "ExecuteTool", {
        ...lease, toolName, toolCallId: toolName.toLowerCase() + "-path-escape",
        argsJson: JSON.stringify({ path: "../..", pattern: "**/*" }),
      }, metadata), (error) => error.code === grpc.status.PERMISSION_DENIED);
      await assert.rejects(callRpc(client, "ExecuteTool", {
        ...lease, toolName, toolCallId: toolName.toLowerCase() + "-symlink-escape",
        argsJson: JSON.stringify({ path: "escape", pattern: "**/*" }),
      }, metadata), (error) => error.code === grpc.status.PERMISSION_DENIED);
    }

    const read = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Read", toolCallId: "read-1", idempotencyKey: "read-1", argsJson: JSON.stringify({ path: "literal+name.ts" }),
    }, metadata);
    assert.equal(read.content[0].text, "Needle here\nsecond line\n");

    const writeRequest = {
      ...lease, toolName: "Write", toolCallId: "write-fixture-1", idempotencyKey: "write-fixture-1",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", content: "first\nsecond\n" }),
    };
    const writeResult = await callRpc(client, "ExecuteTool", writeRequest, metadata);
    assert.equal(writeResult.status, "succeeded");
    const writeMetadata = JSON.parse(writeResult.content.at(-1).json);
    assert.match(writeMetadata.tag, /^[A-F0-9]{4}$/);
    assert.equal(writeMetadata.header, "[hashline-fixture.txt#" + writeMetadata.tag + "]");
    assert.equal(readFileSync(join(workspace, "hashline-fixture.txt"), "utf8"), "first\nsecond\n");

    const editRequest = {
      ...lease, toolName: "Edit", toolCallId: "edit-fixture-1", idempotencyKey: "edit-fixture-1",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", tag: writeMetadata.tag, ops: "PUT 2.=2:\n+SECOND\n" }),
    };
    const editResult = await callRpc(client, "ExecuteTool", editRequest, metadata);
    assert.equal(editResult.status, "succeeded");
    assert.match(JSON.parse(editResult.content.at(-1).json).tag, /^[A-F0-9]{4}$/);
    assert.equal(readFileSync(join(workspace, "hashline-fixture.txt"), "utf8"), "first\nSECOND\n");

    const cutRequest = {
      ...lease, toolName: "Edit", toolCallId: "edit-cut", idempotencyKey: "edit-cut",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", tag: JSON.parse(editResult.content.at(-1).json).tag, ops: "CUT 2.=2 @saved\n" }),
    };
    const cutResult = await callRpc(client, "ExecuteTool", cutRequest, metadata);
    assert.equal(readFileSync(join(workspace, "hashline-fixture.txt"), "utf8"), "first\n");
    const pasteResult = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-paste", idempotencyKey: "edit-paste",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", tag: JSON.parse(cutResult.content.at(-1).json).tag, ops: "PUT >$ @saved\n" }),
    }, metadata);
    assert.equal(readFileSync(join(workspace, "hashline-fixture.txt"), "utf8"), "first\nSECOND\n");

    const registerSource = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-register-source", idempotencyKey: "write-register-source",
      argsJson: JSON.stringify({ path: "register-source.txt", content: "move-across-files\nkeep\n" }),
    }, metadata);
    const registerDestination = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-register-destination", idempotencyKey: "write-register-destination",
      argsJson: JSON.stringify({ path: "register-destination.txt", content: "destination\n" }),
    }, metadata);
    const registerCut = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-cross-file-cut", idempotencyKey: "edit-cross-file-cut",
      argsJson: JSON.stringify({ path: "register-source.txt", tag: JSON.parse(registerSource.content.at(-1).json).tag, ops: "CUT 1.=1 @cross\n" }),
    }, metadata);
    await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-cross-file-paste", idempotencyKey: "edit-cross-file-paste",
      argsJson: JSON.stringify({ path: "register-destination.txt", tag: JSON.parse(registerDestination.content.at(-1).json).tag, ops: "PUT <1 @cross\n" }),
    }, metadata);
    assert.equal(readFileSync(join(workspace, "register-source.txt"), "utf8"), "keep\n");
    assert.equal(readFileSync(join(workspace, "register-destination.txt"), "utf8"), "move-across-files\ndestination\n");
    assert.equal(registerCut.status, "succeeded");

    const moveWrite = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-move", idempotencyKey: "write-move",
      argsJson: JSON.stringify({ path: "move-source.txt", content: "move me\n" }),
    }, metadata);
    const moveResult = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-move", idempotencyKey: "edit-move",
      argsJson: JSON.stringify({ path: "move-source.txt", tag: JSON.parse(moveWrite.content.at(-1).json).tag, ops: "MV move-destination.txt\n" }),
    }, metadata);
    assert.equal(JSON.parse(moveResult.content.at(-1).json).movedFrom, "move-source.txt");
    assert.equal(existsSync(join(workspace, "move-source.txt")), false);
    assert.equal(readFileSync(join(workspace, "move-destination.txt"), "utf8"), "move me\n");
    const moveConflictSource = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-move-conflict-source", idempotencyKey: "write-move-conflict-source",
      argsJson: JSON.stringify({ path: "move-conflict-source.txt", content: "keep source\n" }),
    }, metadata);
    await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-move-conflict-destination", idempotencyKey: "write-move-conflict-destination",
      argsJson: JSON.stringify({ path: "move-conflict-destination.txt", content: "keep destination\n" }),
    }, metadata);
    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-move-conflict", idempotencyKey: "edit-move-conflict",
      argsJson: JSON.stringify({ path: "move-conflict-source.txt", tag: JSON.parse(moveConflictSource.content.at(-1).json).tag, ops: "MV move-conflict-destination.txt\n" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION && /EDIT_CONFLICT/.test(error.details));
    assert.equal(readFileSync(join(workspace, "move-conflict-source.txt"), "utf8"), "keep source\n");
    assert.equal(readFileSync(join(workspace, "move-conflict-destination.txt"), "utf8"), "keep destination\n");

    const deleteWrite = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-delete", idempotencyKey: "write-delete",
      argsJson: JSON.stringify({ path: "delete-me.txt", content: "delete me\n" }),
    }, metadata);
    const deleteResult = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-delete", idempotencyKey: "edit-delete",
      argsJson: JSON.stringify({ path: "delete-me.txt", tag: JSON.parse(deleteWrite.content.at(-1).json).tag, ops: "REM\n" }),
    }, metadata);
    assert.equal(JSON.parse(deleteResult.content.at(-1).json).deleted, true);
    assert.equal(existsSync(join(workspace, "delete-me.txt")), false);

    const bomWrite = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-bom", idempotencyKey: "write-bom",
      argsJson: JSON.stringify({ path: "bom-crlf.txt", content: "\uFEFFalpha\r\nbeta\r\n" }),
    }, metadata);
    await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-bom", idempotencyKey: "edit-bom",
      argsJson: JSON.stringify({ path: "bom-crlf.txt", tag: JSON.parse(bomWrite.content.at(-1).json).tag, ops: "PUT 2.=2:\n+BETA\n" }),
    }, metadata);
    const bomBytes = readFileSync(join(workspace, "bom-crlf.txt"));
    assert.equal(bomBytes.subarray(0, 3).toString("hex"), "efbbbf");
    assert.equal(bomBytes.toString("utf8"), "\uFEFFalpha\r\nBETA\r\n");

    const insertionSeed = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-insertions", idempotencyKey: "write-insertions",
      argsJson: JSON.stringify({ path: "insertions.txt", content: "middle\nlast\n" }),
    }, metadata);
    const insertionTag = JSON.parse(insertionSeed.content.at(-1).json).tag;
    const headInsert = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-head-insert", idempotencyKey: "edit-head-insert",
      argsJson: JSON.stringify({ path: "insertions.txt", tag: insertionTag, ops: "PUT <1:\n+head\n" }),
    }, metadata);
    assert.equal(readFileSync(join(workspace, "insertions.txt"), "utf8"), "head\nmiddle\nlast\n");
    const middleInsert = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-middle-insert", idempotencyKey: "edit-middle-insert",
      argsJson: JSON.stringify({ path: "insertions.txt", tag: JSON.parse(headInsert.content.at(-1).json).tag, ops: "PUT >1:\n+between\n" }),
    }, metadata);
    assert.equal(readFileSync(join(workspace, "insertions.txt"), "utf8"), "head\nbetween\nmiddle\nlast\n");
    assert.equal(JSON.parse(middleInsert.content.at(-1).json).tag, hashlineTag("head\nbetween\nmiddle\nlast\n"));

    const staleSeed = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-stale-position", idempotencyKey: "write-stale-position",
      argsJson: JSON.stringify({ path: "stale-position.txt", content: "old\ncontent\n" }),
    }, metadata);
    const staleTag = JSON.parse(staleSeed.content.at(-1).json).tag;
    writeFileSync(join(workspace, "stale-position.txt"), "external\ncontent\n");
    const staleHead = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-stale-head", idempotencyKey: "edit-stale-head",
      argsJson: JSON.stringify({ path: "stale-position.txt", tag: staleTag, ops: "PUT <1:\n+head\n" }),
    }, metadata);
    assert.equal(readFileSync(join(workspace, "stale-position.txt"), "utf8"), "head\nexternal\ncontent\n");
    writeFileSync(join(workspace, "stale-position.txt"), "external\ncontent\ntail\n");
    const staleTailAfterDrift = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-stale-position-tail", idempotencyKey: "edit-stale-position-tail",
      argsJson: JSON.stringify({ path: "stale-position.txt", tag: JSON.parse(staleHead.content.at(-1).json).tag, ops: "PUT >$:\n+tail\n" }),
    }, metadata);
    assert.equal(readFileSync(join(workspace, "stale-position.txt"), "utf8"), "external\ncontent\ntail\ntail\n");

    for (const [name, encoding, bom] of [["utf16le", "utf16le", [0xff, 0xfe]], ["utf16be", "utf16le", [0xfe, 0xff]]]) {
      const originalText = "alpha\r\nbeta\r\n";
      const seeded = await callRpc(client, "ExecuteTool", {
        ...lease, toolName: "Write", toolCallId: "write-" + name, idempotencyKey: "write-" + name,
        argsJson: JSON.stringify({ path: name + ".txt", content: originalText }),
      }, metadata);
      const tag = JSON.parse(seeded.content.at(-1).json).tag;
      const encodedBody = Buffer.from(originalText, encoding);
      if (name === "utf16be") for (let i = 0; i < encodedBody.length; i += 2) [encodedBody[i], encodedBody[i + 1]] = [encodedBody[i + 1], encodedBody[i]];
      const originalBytes = Buffer.concat([Buffer.from(bom), encodedBody]);
      writeFileSync(join(workspace, name + ".txt"), originalBytes);
      const snapshotDb = new DatabaseSync(dbPath);
      snapshotDb.prepare("UPDATE workspace_snapshots SET content = ?, sha256 = ? WHERE session_id = ? AND path = ? AND tag = ?")
        .run(originalBytes, createHash("sha256").update(originalBytes).digest("hex"), grantedSession.id, join(workspace, name + ".txt"), tag);
      snapshotDb.close();
      const edited = await callRpc(client, "ExecuteTool", {
        ...lease, toolName: "Edit", toolCallId: "edit-" + name, idempotencyKey: "edit-" + name,
        argsJson: JSON.stringify({ path: name + ".txt", tag, ops: "PUT 2.=2:\n+BETA\n" }),
      }, metadata);
      assert.equal(edited.status, "succeeded");
      const expectedBody = Buffer.from("alpha\r\nBETA\r\n", encoding);
      if (name === "utf16be") for (let i = 0; i < expectedBody.length; i += 2) [expectedBody[i], expectedBody[i + 1]] = [expectedBody[i + 1], expectedBody[i]];
      assert.deepEqual(readFileSync(join(workspace, name + ".txt")), Buffer.concat([Buffer.from(bom), expectedBody]));
    }

    const badRegisterWrite = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-register-atomicity", idempotencyKey: "write-register-atomicity",
      argsJson: JSON.stringify({ path: "register-atomicity.txt", content: "captured\nother\n" }),
    }, metadata);
    const badRegisterTag = JSON.parse(badRegisterWrite.content.at(-1).json).tag;
    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-register-failed-cut", idempotencyKey: "edit-register-failed-cut",
      argsJson: JSON.stringify({ path: "register-atomicity.txt", tag: badRegisterTag, ops: "CUT 1.=1 @staged\nCUT 1.=2\n" }),
    }, metadata), (error) => error.code === grpc.status.INVALID_ARGUMENT);
    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-register-uncommitted", idempotencyKey: "edit-register-uncommitted",
      argsJson: JSON.stringify({ path: "register-atomicity.txt", tag: badRegisterTag, ops: "PUT <1 @staged\n" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION && /EDIT_REGISTER_EMPTY/.test(error.details));

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-block-unsupported", idempotencyKey: "edit-block-unsupported",
      argsJson: JSON.stringify({ path: "insertions.txt", tag: JSON.parse(middleInsert.content.at(-1).json).tag, ops: "PUT 1*:\n+not supported\n" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION && /EDIT_BLOCK_UNRESOLVED/.test(error.details));

    const utf16Write = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-utf16", idempotencyKey: "write-utf16",
      argsJson: JSON.stringify({ path: "utf16.txt", content: "alpha\r\nbeta\r\n" }),
    }, metadata);
    writeFileSync(join(workspace, "utf16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("alpha\r\nbeta\r\n", "utf16le")]));
    await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-utf16", idempotencyKey: "edit-utf16",
      argsJson: JSON.stringify({ path: "utf16.txt", tag: JSON.parse(utf16Write.content.at(-1).json).tag, ops: "PUT 2.=2:\n+BETA\n" }),
    }, metadata);
    const utf16Bytes = readFileSync(join(workspace, "utf16.txt"));
    assert.equal(utf16Bytes.subarray(0, 2).toString("hex"), "fffe");
    assert.equal(utf16Bytes.subarray(2).toString("utf16le"), "alpha\r\nBETA\r\n");

    const staleTailSeed = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-stale-tail", idempotencyKey: "write-stale-tail",
      argsJson: JSON.stringify({ path: "stale-tail.txt", content: "base\n" }),
    }, metadata);
    writeFileSync(join(workspace, "stale-tail.txt"), "external\nbase\n");
    const staleTail = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-stale-tail", idempotencyKey: "edit-stale-tail",
      argsJson: JSON.stringify({ path: "stale-tail.txt", tag: JSON.parse(staleTailSeed.content.at(-1).json).tag, ops: "PUT >$:\n+tail\n" }),
    }, metadata);
    assert.equal(staleTail.status, "succeeded");
    assert.equal(readFileSync(join(workspace, "stale-tail.txt"), "utf8"), "external\nbase\ntail\n");

    const staleAnchorSeed = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-stale-anchor", idempotencyKey: "write-stale-anchor",
      argsJson: JSON.stringify({ path: "stale-anchor.txt", content: "before\nanchor\nafter\n" }),
    }, metadata);
    writeFileSync(join(workspace, "stale-anchor.txt"), "external\nbefore\nanchor\nafter\n");
    const recoveredAnchor = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-stale-anchor", idempotencyKey: "edit-stale-anchor",
      argsJson: JSON.stringify({ path: "stale-anchor.txt", tag: JSON.parse(staleAnchorSeed.content.at(-1).json).tag, ops: "PUT 2.=2:\n+ANCHOR\n" }),
    }, metadata);
    assert.equal(recoveredAnchor.status, "succeeded");
    assert.match(JSON.parse(recoveredAnchor.content.at(-1).json).notice, /recovered/i);
    assert.equal(readFileSync(join(workspace, "stale-anchor.txt"), "utf8"), "external\nbefore\nANCHOR\nafter\n");

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-block-unsupported", idempotencyKey: "edit-block-unsupported",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", tag: JSON.parse(pasteResult.content.at(-1).json).tag, ops: "PUT 1*:\n+block\n" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION && /EDIT_BLOCK_UNRESOLVED/.test(error.details));

    mkdirSync(join(workspace, "real"));
    mkdirSync(join(workspace, "typo"));
    const recoverWrite = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-recover", idempotencyKey: "write-recover",
      argsJson: JSON.stringify({ path: "real/recover.txt", content: "before\nafter\n" }),
    }, metadata);
    const recoveredEdit = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-recover", idempotencyKey: "edit-recover",
      argsJson: JSON.stringify({ path: "typo/recover.txt", tag: JSON.parse(recoverWrite.content.at(-1).json).tag, ops: "PUT 1.=1:\n+recovered\n" }),
    }, metadata);
    assert.equal(JSON.parse(recoveredEdit.content.at(-1).json).path, "real/recover.txt");
    assert.match(JSON.parse(recoveredEdit.content.at(-1).json).notice, /recovered/i);
    assert.equal(readFileSync(join(workspace, "real/recover.txt"), "utf8"), "recovered\nafter\n");
    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Edit", toolCallId: "edit-stale-tag", idempotencyKey: "edit-stale-tag",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", tag: writeMetadata.tag, ops: "PUT 1.=1:\n+overwritten\n" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION && /EDIT_TAG_MISMATCH/.test(error.details));

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, sessionId: deniedSession.id, turnId: deniedAdmission.turnId,
      runtimeGeneration: deniedAdmission.runtimeGeneration, owner: deniedAdmission.owner,
      leaseToken: deniedAdmission.leaseToken, toolName: "Edit", toolCallId: "edit-denied", idempotencyKey: "edit-denied",
      argsJson: JSON.stringify({ path: "hashline-fixture.txt", tag: writeMetadata.tag, ops: "PUT >$:\n+no\n" }),
    }, metadata), (error) => error.code === grpc.status.PERMISSION_DENIED && /workspace.edit/.test(error.details));

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, leaseToken: "invalid", toolName: "Write", toolCallId: "write-lease-denied", idempotencyKey: "write-lease-denied",
      argsJson: JSON.stringify({ path: "lease-denied.txt", content: "no" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION);
    assert.equal(existsSync(join(workspace, "lease-denied.txt")), false);

    let dropNextExecuteToolResponse = true;
    lossyClient = createRawHostClient(socketPath, [(options, nextCall) => {
      const call = nextCall(options);
      return new grpc.InterceptingCall(call, {
        start(metadata, listener, next) {
          let droppedResponse = false;
          next(metadata, {
            onReceiveMetadata: listener.onReceiveMetadata,
            onReceiveMessage(message) {
              const isTarget = options.method_definition.path.endsWith("/ExecuteTool") && dropNextExecuteToolResponse;
              if (isTarget) {
                dropNextExecuteToolResponse = false;
                droppedResponse = true;
              }
              if (!isTarget) listener.onReceiveMessage(message);
            },
            onReceiveStatus(status) {
              if (droppedResponse) {
                listener.onReceiveStatus({ ...status, code: grpc.status.UNAVAILABLE, details: "simulated lost ExecuteTool response" });
                return;
              }
              listener.onReceiveStatus(status);
            },
          });
        },
      });
    }]);
    const retryRequest = {
      ...lease, toolName: "Write", toolCallId: "write-retry-1", idempotencyKey: "write-retry-1",
      argsJson: JSON.stringify({ path: "retry-fixture.txt", content: "original\n" }),
    };
    await assert.rejects(callRpc(lossyClient, "ExecuteTool", retryRequest, metadata), (error) =>
      error.code === grpc.status.UNAVAILABLE && error.details === "simulated lost ExecuteTool response");
    assert.equal(readFileSync(join(workspace, "retry-fixture.txt"), "utf8"), "original\n");
    writeFileSync(join(workspace, "retry-fixture.txt"), "later user change\n");
    const retryResult = await callRpc(client, "ExecuteTool", retryRequest, metadata);
    assert.equal(retryResult.status, "succeeded");
    assert.equal(JSON.parse(retryResult.content.at(-1).json).sha256, createHash("sha256").update("original\n").digest("hex"));
    assert.equal(readFileSync(join(workspace, "retry-fixture.txt"), "utf8"), "later user change\n");

    const editRetryWrite = await callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "edit-retry-seed", idempotencyKey: "edit-retry-seed",
      argsJson: JSON.stringify({ path: "edit-retry.txt", content: "before\n" }),
    }, metadata);
    const editRetryTag = JSON.parse(editRetryWrite.content.at(-1).json).tag;
    const editRetryRequest = {
      ...lease, toolName: "Edit", toolCallId: "edit-response-loss", idempotencyKey: "edit-response-loss",
      argsJson: JSON.stringify({ path: "edit-retry.txt", tag: editRetryTag, ops: "PUT 1.=1:\n+after\n" }),
    };
    dropNextExecuteToolResponse = true;
    await assert.rejects(callRpc(lossyClient, "ExecuteTool", editRetryRequest, metadata), (error) =>
      error.code === grpc.status.UNAVAILABLE && error.details === "simulated lost ExecuteTool response");
    writeFileSync(join(workspace, "edit-retry.txt"), "later edit\n");
    const editRetryResult = await callRpc(client, "ExecuteTool", editRetryRequest, metadata);
    assert.equal(editRetryResult.status, "succeeded");
    assert.equal(JSON.parse(editRetryResult.content.at(-1).json).ops, "PUT 1.=1:\n+after\n");
    assert.equal(readFileSync(join(workspace, "edit-retry.txt"), "utf8"), "later edit\n");

    const unknownDb = new DatabaseSync(dbPath);
    unknownDb.exec("CREATE TRIGGER fail_write_result BEFORE UPDATE ON idempotency WHEN OLD.idempotency_key = 'write-unknown-1' BEGIN SELECT RAISE(ABORT, 'simulated result persistence loss'); END");
    unknownDb.close();
    const unknownRequest = {
      ...lease, toolName: "Write", toolCallId: "write-unknown-1", idempotencyKey: "write-unknown-1",
      argsJson: JSON.stringify({ path: "unknown-fixture.txt", content: "written\n" }),
    };
    const unknownResult = await callRpc(client, "ExecuteTool", unknownRequest, metadata);
    assert.equal(unknownResult.status, "unknown_outcome");
    assert.equal(unknownResult.errorCode, "TOOL_UNKNOWN_OUTCOME");
    assert.equal(readFileSync(join(workspace, "unknown-fixture.txt"), "utf8"), "written\n");
    const clearUnknownTriggerDb = new DatabaseSync(dbPath);
    clearUnknownTriggerDb.exec("DROP TRIGGER fail_write_result");
    clearUnknownTriggerDb.close();
    writeFileSync(join(workspace, "unknown-fixture.txt"), "later unknown outcome edit\n");
    const recoveredUnknown = await callRpc(client, "ExecuteTool", unknownRequest, metadata);
    assert.equal(recoveredUnknown.status, "unknown_outcome");
    assert.equal(recoveredUnknown.errorCode, "TOOL_UNKNOWN_OUTCOME");
    assert.equal(readFileSync(join(workspace, "unknown-fixture.txt"), "utf8"), "later unknown outcome edit\n");

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, sessionId: deniedSession.id, turnId: deniedAdmission.turnId,
      runtimeGeneration: deniedAdmission.runtimeGeneration, owner: deniedAdmission.owner,
      leaseToken: deniedAdmission.leaseToken, toolName: "Write", toolCallId: "write-denied", idempotencyKey: "write-denied",
      argsJson: JSON.stringify({ path: "denied.txt", content: "no" }),
    }, metadata), (error) => error.code === grpc.status.PERMISSION_DENIED && /workspace.write/.test(error.details));

    const cancellationDb = new DatabaseSync(dbPath);
    cancellationDb.prepare("UPDATE turns SET status = 'cancellation_requested' WHERE id = ?").run(admission.turnId);
    cancellationDb.close();
    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, toolName: "Write", toolCallId: "write-cancelled", idempotencyKey: "write-cancelled",
      argsJson: JSON.stringify({ path: "cancelled.txt", content: "no" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION && /TURN_CANCELLED/.test(error.details));
    assert.equal(existsSync(join(workspace, "cancelled.txt")), false);

    const auditDb = new DatabaseSync(dbPath);
    try {
      const audit = auditDb.prepare("SELECT type, payload_json FROM events WHERE type IN ('audit.write', 'audit.edit') ORDER BY rowid").all();
      assert.ok(audit.some((row) => row.type === "audit.write" && row.payload_json.includes('"outcome":"succeeded"')));
      assert.ok(audit.some((row) => row.type === "audit.edit" && row.payload_json.includes('"outcome":"succeeded"')));
      assert.ok(audit.some((row) => row.type === "audit.write" && row.payload_json.includes('"decision":"denied"')));
      assert.ok(audit.some((row) => row.type === "audit.edit" && row.payload_json.includes('"decision":"denied"')));
      assert.ok(audit.every((row) => !String(row.payload_json).includes("first") && !String(row.payload_json).includes("original")));
    } finally {
      auditDb.close();
    }

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, leaseToken: "wrong-lease", toolName: "Glob", toolCallId: "glob-denied-lease",
      argsJson: JSON.stringify({ pattern: "**/*" }),
    }, metadata), (error) => error.code === grpc.status.FAILED_PRECONDITION);

    await assert.rejects(callRpc(client, "ExecuteTool", {
      ...lease, sessionId: deniedSession.id, turnId: deniedAdmission.turnId,
      runtimeGeneration: deniedAdmission.runtimeGeneration, owner: deniedAdmission.owner,
      leaseToken: deniedAdmission.leaseToken, toolName: "Grep", toolCallId: "grep-denied-grant",
      argsJson: JSON.stringify({ pattern: "Needle" }),
    }, metadata), (error) => error.code === grpc.status.PERMISSION_DENIED && /workspace.read/.test(error.details));
  } finally {
    lossyClient?.close();
    client?.close();
    await host?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace search streams beyond 128 KiB and keeps rg/fallback security parity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nh-workspace-search-parity-"));
  chmodSync(dir, 0o700);
  const workspace = join(dir, "project");
  const outside = join(dir, "outside");
  mkdirSync(workspace);
  mkdirSync(outside);

  // Large file (> 256 KiB) with needle well past the legacy 128 KiB ceiling.
  const padding = `${"a".repeat(127)}\n`.repeat(2200); // ~281.6 KiB
  writeFileSync(join(workspace, "large.txt"), `${padding}BEYOND_128K_NEEDLE\n`);
  writeFileSync(join(workspace, "notes.ts"), "ordinary line\nBEYOND_128K_NEEDLE in ts\n");
  writeFileSync(join(workspace, ".env.production"), "BEYOND_128K_NEEDLE secret\n");
  writeFileSync(join(workspace, ".env.example"), "BEYOND_128K_NEEDLE example\n");
  writeFileSync(join(workspace, ".npmrc"), "BEYOND_128K_NEEDLE token\n");
  writeFileSync(join(workspace, "server.pem"), "BEYOND_128K_NEEDLE key\n");
  writeFileSync(join(outside, "leak.txt"), "BEYOND_128K_NEEDLE outside\n");
  symlinkSync(join(outside, "leak.txt"), join(workspace, "leak-link.txt"));
  symlinkSync(outside, join(workspace, "escape-dir"));

  const store = new NodeHostStore(join(dir, "host.sqlite"));
  try {
    const session = createSession(store, {
      projectRoot: workspace,
      title: "Parity search",
      idempotencyKey: "",
      isolated: false,
      configurationJson: "",
    });
    store.db
      .prepare(
        "INSERT INTO capability_grants(id, session_id, project_root, capability, capability_class, revoked, created_at_ms) VALUES (?, ?, ?, 'read', 'workspace.read', 0, ?)",
      )
      .run(store.generateId("cap"), session.id, session.projectRoot, store.nowMs());
    const admission = beginTurn(store, {
      sessionId: session.id,
      runtimeGeneration: 1,
      owner: "test-runtime",
    });
    const baseReq = {
      sessionId: session.id,
      turnId: admission.turnId,
      runtimeGeneration: admission.runtimeGeneration,
      owner: admission.owner,
      leaseToken: admission.leaseToken,
      principal: "agent-runtime",
      toolCallId: "tc-parity",
    };

    const rgGrep = await executeWorkspaceSearch(store, {
      ...baseReq,
      toolName: "Grep",
      argsJson: JSON.stringify({ pattern: "BEYOND_128K_NEEDLE" }),
    });
    const fallbackGrep = await executeWorkspaceSearch(
      store,
      {
        ...baseReq,
        toolName: "Grep",
        argsJson: JSON.stringify({ pattern: "BEYOND_128K_NEEDLE" }),
      },
      { disableRipgrep: true },
    );
    const missingRgGrep = await executeWorkspaceSearch(
      store,
      {
        ...baseReq,
        toolName: "Grep",
        argsJson: JSON.stringify({ pattern: "BEYOND_128K_NEEDLE" }),
      },
      { rgBinary: "definitely-missing-rg-binary-loom-test" },
    );

    const normalize = (res) => res.content[0].text.split("\n").filter(Boolean).sort();
    const expected = [
      ".env.example:1:BEYOND_128K_NEEDLE example",
      "large.txt:2201:BEYOND_128K_NEEDLE",
      "notes.ts:2:BEYOND_128K_NEEDLE in ts",
    ];
    assert.deepEqual(normalize(rgGrep), expected);
    assert.deepEqual(normalize(fallbackGrep), expected);
    assert.deepEqual(normalize(missingRgGrep), expected);

    // Bundled @vscode/ripgrep works end-to-end even with PATH cleared.
    const previousPath = process.env.PATH;
    const previousRgEnv = process.env.LOOM_RG_PATH;
    try {
      process.env.PATH = "";
      delete process.env.LOOM_RG_PATH;
      const bundled = resolveRipgrepBinary();
      assert.equal(bundled.source, "bundled");
      assert.ok(bundled.path);
      const bundledGrep = await executeWorkspaceSearch(store, {
        ...baseReq,
        toolName: "Grep",
        argsJson: JSON.stringify({ pattern: "BEYOND_128K_NEEDLE" }),
      });
      assert.deepEqual(normalize(bundledGrep), expected);

      // Explicit LOOM_RG_PATH disable sentinel falls back cleanly to async Node traversal.
      process.env.LOOM_RG_PATH = "";
      const disabledGrep = await executeWorkspaceSearch(store, {
        ...baseReq,
        toolName: "Grep",
        argsJson: JSON.stringify({ pattern: "BEYOND_128K_NEEDLE" }),
      });
      assert.deepEqual(normalize(disabledGrep), expected);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousRgEnv === undefined) delete process.env.LOOM_RG_PATH;
      else process.env.LOOM_RG_PATH = previousRgEnv;
    }

    // Sensitive path and symlink escape policy parity.
    assert.equal(isSensitivePath(join(workspace, ".env.production")), true);
    assert.equal(isSensitivePath(join(workspace, ".env.example")), false);
    assert.equal(isSensitivePath(join(workspace, ".npmrc")), true);
    assert.equal(isSensitivePath(join(workspace, "server.pem")), true);

    for (const toolName of ["Glob", "Grep"]) {
      await assert.rejects(
        () =>
          executeWorkspaceSearch(store, {
            ...baseReq,
            toolName,
            argsJson: JSON.stringify({ path: "escape-dir", pattern: ".*" }),
          }),
        (err) => err && err.code === grpc.status.PERMISSION_DENIED,
      );
      await assert.rejects(
        () =>
          executeWorkspaceSearch(store, {
            ...baseReq,
            toolName,
            argsJson: JSON.stringify({ path: "leak-link.txt", pattern: "BEYOND" }),
          }),
        (err) => err && err.code === grpc.status.PERMISSION_DENIED,
      );
    }

    // Explicit invalidation surfaces newly added files immediately.
    const globBefore = await executeWorkspaceSearch(store, {
      ...baseReq,
      toolName: "Glob",
      argsJson: JSON.stringify({ pattern: "*.txt" }),
    });
    assert.equal(globBefore.content[0].text, "large.txt");
    writeFileSync(join(workspace, "fresh.txt"), "hello\n");
    invalidateWorkspaceSearchIndex();
    const globAfter = await executeWorkspaceSearch(store, {
      ...baseReq,
      toolName: "Glob",
      argsJson: JSON.stringify({ pattern: "*.txt" }),
    });
    assert.deepEqual(globAfter.content[0].text.split("\n").sort(), ["fresh.txt", "large.txt"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
