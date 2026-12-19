import assert from "node:assert/strict";
import { mkdtempSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { startNodeHostServer } from "../dist/index.js";

const PROTO_PATH = resolve(import.meta.dirname, "../../../packages/host-protocol/proto/agent_host/v1/host.proto");

function clientFor(socketPath) {
  const definition = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
  return new (grpc.loadPackageDefinition(definition).agent_host.v1.HostControl)(`unix://${socketPath}`, grpc.credentials.createInsecure());
}

function desktop(client, method, params, token) {
  const metadata = new grpc.Metadata();
  metadata.add("x-pi-host-token", token);
  return new Promise((resolveCall, rejectCall) => client.ExecuteDesktopRpc(
    { method, paramsJson: JSON.stringify(params) },
    metadata,
    { deadline: new Date(Date.now() + 5_000) },
    (error, response) => error ? rejectCall(error) : resolveCall(JSON.parse(response.resultJson)),
  ));
}

test("network.configureProxy rejects non-loopback system relays as INVALID_ARGUMENT", async () => {
  const root = mkdtempSync(join(tmpdir(), "node-host-network-proxy-"));
  chmodSync(root, 0o700);
  const socketPath = join(root, "host.sock");
  const token = "a".repeat(64);
  const host = await startNodeHostServer({ socketPath, dbPath: join(root, "host.sqlite"), authToken: token, protoPath: PROTO_PATH });
  const client = clientFor(socketPath);
  try {
    await assert.rejects(
      desktop(client, "network.configureProxy", {
        settings: { mode: "system" },
        systemProxyRelayUrl: "socks5://198.51.100.10:1080",
      }, token),
      (error) => error.code === grpc.status.INVALID_ARGUMENT && /relay is invalid/u.test(error.details),
    );
  } finally {
    client.close();
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
