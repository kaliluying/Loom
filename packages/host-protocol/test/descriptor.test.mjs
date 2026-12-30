import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(PKG_ROOT, "../..");
const PROTO_PATH = join(PKG_ROOT, "proto/agent_host/v1/host.proto");
const GENERATED_MJS = join(PKG_ROOT, "generated/host-control-descriptor.mjs");
const GENERATED_DTS = join(PKG_ROOT, "generated/host-control-descriptor.d.ts");
const GENERATOR_SCRIPT = join(PKG_ROOT, "scripts/generate-descriptor.mjs");

const LOADER_OPTIONS = {
  keepCase: false,
  longs: Number,
  enums: String,
  defaults: true,
  oneofs: true,
};

const requireFromNodeHost = createRequire(join(REPO_ROOT, "apps/node-host/package.json"));
const protoLoader = requireFromNodeHost("@grpc/proto-loader");
const grpc = requireFromNodeHost("@grpc/grpc-js");

test("generated static protobuf descriptor exists and matches canonical host.proto", () => {
  assert.equal(existsSync(GENERATED_MJS), true, "expected generated/host-control-descriptor.mjs to exist");
  assert.equal(existsSync(GENERATED_DTS), true, "expected generated/host-control-descriptor.d.ts to exist");

  // --check must exit 0 with zero drift against proto/agent_host/v1/host.proto
  execFileSync(process.execPath, [GENERATOR_SCRIPT, "--check"], { cwd: PKG_ROOT, stdio: "pipe" });
});

test("precompiled descriptor matches protoLoader.loadSync service surface and wire encoding", async () => {
  const mod = await import(`${pathToFileURL(GENERATED_MJS).href}?t=${Date.now()}`);
  const expectedSha256 = createHash("sha256").update(readFileSync(PROTO_PATH)).digest("hex");

  assert.equal(mod.HOST_CONTROL_SERVICE_NAME, "agent_host.v1.HostControl");
  assert.equal(mod.HOST_CONTROL_PROTO_SHA256, expectedSha256);
  assert.equal(typeof mod.HOST_CONTROL_DESCRIPTOR_JSON, "object");
  assert.ok(mod.HOST_CONTROL_DESCRIPTOR_JSON !== null);

  const fromProto = protoLoader.loadSync(PROTO_PATH, LOADER_OPTIONS);
  const fromDescriptor = protoLoader.fromJSON(mod.HOST_CONTROL_DESCRIPTOR_JSON, LOADER_OPTIONS);

  assert.deepEqual(
    Object.keys(fromDescriptor).sort(),
    Object.keys(fromProto).sort(),
    "package definition entries must match",
  );

  const protoService = fromProto["agent_host.v1.HostControl"];
  const descService = fromDescriptor["agent_host.v1.HostControl"];
  const protoMethods = Object.keys(protoService).sort();
  const descMethods = Object.keys(descService).sort();
  assert.deepEqual(descMethods, protoMethods, "RPC method names must match");

  for (const methodName of protoMethods) {
    const expected = protoService[methodName];
    const actual = descService[methodName];
    assert.equal(actual.path, expected.path, `path mismatch for ${methodName}`);
    assert.equal(actual.requestStream, expected.requestStream, `requestStream mismatch for ${methodName}`);
    assert.equal(actual.responseStream, expected.responseStream, `responseStream mismatch for ${methodName}`);
    assert.equal(actual.originalName, expected.originalName, `originalName mismatch for ${methodName}`);
  }

  // Verify cross-serialization compatibility (encode with descriptor, decode with loadSync & vice versa)
  const sampleHandshake = {
    protocolVersion: 1,
    hostVersion: "node-host-0.1",
    serverPrincipal: "node-host",
    capabilities: ["sessions", "events.subscribe"],
  };
  const encodedByDescriptor = descService.Handshake.responseSerialize(sampleHandshake);
  const decodedByProto = protoService.Handshake.responseDeserialize(encodedByDescriptor);
  assert.deepEqual(decodedByProto, sampleHandshake);

  const encodedByProto = protoService.Handshake.responseSerialize(sampleHandshake);
  const decodedByDescriptor = descService.Handshake.responseDeserialize(encodedByProto);
  assert.deepEqual(decodedByDescriptor, sampleHandshake);

  // Verify proto3 defaults match identically for sparse messages
  const sparseHealthProto = protoService.Health.responseDeserialize(
    protoService.Health.responseSerialize({}),
  );
  const sparseHealthDescriptor = descService.Health.responseDeserialize(
    descService.Health.responseSerialize({}),
  );
  assert.deepEqual(sparseHealthDescriptor, sparseHealthProto);

  // Verify map<string, string> fields preserve object map semantics identically to loadSync
  const sampleMcpRecord = {
    id: "mcp-1",
    name: "example",
    env: { NODE_ENV: "production", API_KEY: "redacted" },
    headers: { "x-test": "1" },
  };
  const mcpBytes = fromDescriptor["agent_host.v1.McpServerRecord"].serialize(sampleMcpRecord);
  const mcpDecodedByProto = fromProto["agent_host.v1.McpServerRecord"].deserialize(mcpBytes);
  const mcpDecodedByDesc = fromDescriptor["agent_host.v1.McpServerRecord"].deserialize(mcpBytes);
  assert.deepEqual(mcpDecodedByDesc.env, sampleMcpRecord.env);
  assert.deepEqual(mcpDecodedByDesc.headers, sampleMcpRecord.headers);
  assert.deepEqual(mcpDecodedByDesc, mcpDecodedByProto);

  // Verify NetworkRequest/NetworkResponse map headers preserve object semantics
  const sampleNetReq = { headers: { accept: "application/json" } };
  const netBytes = fromDescriptor["agent_host.v1.NetworkRequest"].serialize(sampleNetReq);
  const netDecoded = fromProto["agent_host.v1.NetworkRequest"].deserialize(netBytes);
  assert.deepEqual(netDecoded.headers, sampleNetReq.headers);

  // Verify grpc.loadPackageDefinition exposes identical client constructor method paths
  const protoClientCtor = grpc.loadPackageDefinition(fromProto).agent_host.v1.HostControl;
  const descClientCtor = grpc.loadPackageDefinition(fromDescriptor).agent_host.v1.HostControl;
  assert.deepEqual(
    Object.keys(descClientCtor.service).sort(),
    Object.keys(protoClientCtor.service).sort(),
  );
});
