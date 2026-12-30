import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { LocalHostClient } from "../../desktop/electron/main/local-host-client.ts";
import { startNodeHostServer } from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

test("production HostControl server and client do not call protoLoader.loadSync", () => {
  const grpcServerSource = readFileSync(join(REPO_ROOT, "apps/node-host/src/grpc-server.ts"), "utf8");
  const clientSource = readFileSync(
    join(REPO_ROOT, "apps/desktop/electron/main/local-host-client.ts"),
    "utf8",
  );
  assert.equal(
    /protoLoader\.loadSync\s*\(/.test(grpcServerSource),
    false,
    "grpc-server.ts must load the precompiled descriptor instead of protoLoader.loadSync",
  );
  assert.equal(
    /protoLoader\.loadSync\s*\(/.test(clientSource),
    false,
    "local-host-client.ts must load the precompiled descriptor instead of protoLoader.loadSync",
  );
});

test("Local Host and LocalHostClient interoperate using precompiled descriptor without protoPath", async () => {
  const root = mkdtempSync(join(tmpdir(), "loom-proto-desc-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), "hello\n", "utf8");

  const socketPath = join(root, "host.sock");
  const dbPath = join(root, "host.sqlite");
  const authToken = randomBytes(32).toString("hex");
  let host;
  let client;

  try {
    host = await startNodeHostServer({ socketPath, dbPath, authToken });
    client = new LocalHostClient({ socketPath, authToken });
    await client.connect();

    const health = await client.health();
    assert.equal(health.status, "SERVING");
    assert.equal(health.protocolVersion, 1);

    const handshake = await client.handshake("electron-main", "loom-proto-test");
    assert.equal(handshake.serverPrincipal, "node-host");
    assert.ok(Array.isArray(handshake.capabilities));
    assert.ok(handshake.capabilities.includes("sessions"));

    const created = await client.createSession(project, "descriptor wire test");
    assert.equal(created.title, "descriptor wire test");
    assert.equal(created.messageCount, 0);

    const loaded = await client.getSession(created.id);
    assert.equal(loaded.id, created.id);
    assert.equal(loaded.projectRoot, realpathSync(project));

    await assert.rejects(
      () => client.getSession("missing-session-id"),
      (error) => Boolean(error && typeof error === "object" && "code" in error && error.code === 5),
    );
  } finally {
    client?.close();
    await host?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
