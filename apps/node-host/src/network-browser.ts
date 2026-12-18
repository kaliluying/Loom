import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CancelledError, DeadlineExceededError, InvalidArgumentError, NotFoundError, PermissionDeniedError, UnavailableError } from "./errors.js";
import { resolveCredential } from "./credentials.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import { ensureActiveSession, readSessionRow } from "./sessions.js";
import { NodeSecretStore } from "./secrets.js";
import { readNumber, readString } from "./store.js";
import type { NodeHostStore } from "./store.js";
import { verifyTurnLeaseLocked } from "./turn-leases.js";
import type * as grpc from "@grpc/grpc-js";

const MAX_RESPONSE = 4 * 1024 * 1024;
const MAX_ARTIFACT = 1024 * 1024;
const MAX_CHUNK = 64 * 1024;
const ARTIFACT_ID = /^artifact_[0-9a-f]{32}$/;

function unlinkIfExists(path: string): void {
  try { unlinkSync(path); } catch { /* cleanup is best effort */ }
}

function cloudMetadata(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return ["169.254.169.254", "100.100.100.200", "metadata.google.internal", "metadata", "instance-data", "fd00:ec2::254", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe"].includes(normalized);
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function verifyLease(store: NodeHostStore, input: { sessionId: string; turnId: string; runtimeGeneration: number; owner: string; leaseToken: string }): void {
  if (!input.turnId) return;
  const result = verifyTurnLeaseLocked(store, { ...input, createFenceError: (code) => new PermissionDeniedError(code) });
  if (!result.ok) throw result.error;
}

function networkGrant(store: NodeHostStore, sessionId: string): boolean {
  return store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = 'network.outbound' AND capability_class = 'network.outbound' AND revoked = 0 LIMIT 1", sessionId) !== null;
}

function once(url: URL, method: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<{ status: number; headers: Record<string, string>; data: Buffer; truncated: boolean }> {
  return new Promise((resolveResponse, rejectResponse) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)({ protocol: url.protocol, hostname: url.hostname, port: url.port || undefined, path: `${url.pathname || "/"}${url.search}`, method, headers, signal }, (response) => {
      const chunks: Buffer[] = []; let bytes = 0; let truncated = false;
      response.on("data", (chunk: Buffer) => {
        const data = Buffer.from(chunk); const remaining = MAX_RESPONSE - bytes;
        if (data.length > remaining) { if (remaining > 0) chunks.push(data.subarray(0, remaining)); bytes = MAX_RESPONSE; truncated = true; response.destroy(); return; }
        chunks.push(data); bytes += data.length;
      });
      response.on("end", () => resolveResponse({ status: response.statusCode ?? 0, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.at(-1) ?? "" : value ?? ""])), data: Buffer.concat(chunks), truncated }));
      response.on("close", () => { if (truncated) resolveResponse({ status: response.statusCode ?? 0, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.at(-1) ?? "" : value ?? ""])), data: Buffer.concat(chunks), truncated }); });
      response.on("error", rejectResponse);
    });
    request.on("error", rejectResponse); if (body) request.write(body); request.end();
  });
}

async function executeNetwork(store: NodeHostStore, secrets: NodeSecretStore, req: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const sessionId = readStringField(req, "sessionId"); const urlText = readStringField(req, "url"); const principal = readStringField(req, "principal", "electron-main");
  ensureActiveSession(store, sessionId);
  if (!["electron-main", "agent-runtime"].includes(principal) && !principal.startsWith("mcp:")) throw new PermissionDeniedError("unauthorized principal");
  verifyLease(store, { sessionId, turnId: readStringField(req, "turnId"), runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken") });
  const idempotencyKey = readStringField(req, "idempotencyKey");
  const requestHash = idempotencyKey ? store.commandRequestHash(idempotencyKey, { sessionId, url: urlText, method: readStringField(req, "method", "GET"), body: readStringField(req, "body"), credentialId: readStringField(req, "credentialId"), idempotencyKey }) : "";
  const cached = store.readIdempotentResult(idempotencyKey, requestHash); if (cached) return cached;
  let credentialRef = ""; let credentialPurpose = ""; let redirects = 0;
  try {
    if (!networkGrant(store, sessionId)) throw new PermissionDeniedError("capability network.outbound not granted");
    const headers = { ...(req.headers && typeof req.headers === "object" ? req.headers as Record<string, string> : {}) };
    const credentialId = readStringField(req, "credentialId");
    if (credentialId) { const cred = resolveCredential(store, secrets, { sessionId, credentialId, purpose: readStringField(req, "credentialPurpose"), turnId: readStringField(req, "turnId"), runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken"), principal }); if (!Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${cred.secretValue}`; credentialPurpose = readStringField(req, "credentialPurpose") || cred.purpose; credentialRef = `credential:${credentialId}`; }
    let current = new URL(urlText); if (!["http:", "https:"].includes(current.protocol)) throw new InvalidArgumentError("only http(s) URLs allowed");
    if (cloudMetadata(current.hostname)) throw new PermissionDeniedError("egress to cloud metadata host is disallowed");
    const destinations = Array.isArray(req.allowedDestinations) ? req.allowedDestinations.filter((value): value is string => typeof value === "string") : [];
    const allowed = (url: URL) => destinations.length === 0 || destinations.some((raw) => { const item = raw.trim().toLowerCase(); return item.startsWith("*.") ? url.hostname.toLowerCase() === item.slice(2) || url.hostname.toLowerCase().endsWith(`.${item.slice(2)}`) : item.includes(":") ? `${url.hostname.toLowerCase()}:${url.port}` === item : url.hostname.toLowerCase() === item; });
    if (!allowed(current)) throw new PermissionDeniedError(`destination ${current.hostname.toLowerCase()} not allowed by network policy`);
    const controller = new AbortController(); let timedOut = false; const cancel = () => controller.abort(); signal.addEventListener("abort", cancel, { once: true }); const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(100, readNumberField(req, "timeoutMs", 15000)));
    try { while (true) { if (controller.signal.aborted) throw timedOut ? new DeadlineExceededError("network request timed out") : new CancelledError("network request cancelled"); let response; try { response = await once(current, readStringField(req, "method", "GET").toUpperCase(), headers, readStringField(req, "body"), controller.signal); } catch (error) { if (controller.signal.aborted) throw timedOut ? new DeadlineExceededError("network request timed out") : new CancelledError("network request cancelled"); throw new UnavailableError(`network connection failed: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}`); }
      const location = response.headers.location; if (response.status >= 300 && response.status <= 399 && readStringField(req, "redirectPolicy", "follow") === "error") throw new InvalidArgumentError("REDIRECT_DISALLOWED: net.fetch redirect policy refused a 3xx response");
      if (response.status >= 300 && response.status <= 399 && location && readStringField(req, "redirectPolicy", "follow") === "follow") { if (redirects >= 5) throw new UnavailableError("TOO_MANY_REDIRECTS: too many redirects"); const next = new URL(location, current); if (!["http:", "https:"].includes(next.protocol)) throw new PermissionDeniedError("redirect to non-http(s) URL disallowed"); if (cloudMetadata(next.hostname)) throw new PermissionDeniedError("egress to cloud metadata host is disallowed"); if (!allowed(next)) throw new PermissionDeniedError(`redirect to unauthorized destination ${next.hostname.toLowerCase()} refused`); if (next.origin !== current.origin) for (const key of Object.keys(headers)) if (["authorization", "proxy-authorization", "cookie"].includes(key.toLowerCase())) delete headers[key]; current = next; redirects++; continue; }
      const result = { status: response.status, headers: response.headers, body: response.data.toString("utf8"), final_url: current.toString(), redirect_count: redirects, truncated: response.truncated, result_hash: createHash("sha256").update(response.data).digest("hex"), error_code: "" };
      return store.withImmediateTransaction(() => { store.appendEvent("audit.network.request", sessionId, { principal, sessionId, turnId: readStringField(req, "turnId"), url: urlText, method: readStringField(req, "method", "GET").toUpperCase(), status: response.status, decision: "allowed", credentialRef, credentialPurpose, redirectCount: redirects, bytes: response.data.length }); store.writeIdempotentResult(idempotencyKey, requestHash, result); return result; });
    } } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
  } catch (error) { if (!(error instanceof CancelledError)) store.withImmediateTransaction(() => store.appendEvent("audit.network.request", sessionId, { principal, sessionId, turnId: readStringField(req, "turnId"), url: urlText.slice(0, 512), method: readStringField(req, "method", "GET").toUpperCase(), status: 0, decision: "denied", credentialRef, credentialPurpose, redirectCount: redirects, bytes: 0, reason: error instanceof Error ? error.message.slice(0, 256) : "request failed" })); throw error; }
}

function browser(store: NodeHostStore, req: Record<string, unknown>): Record<string, unknown> {
  const sessionId = readStringField(req, "sessionId"); const action = readStringField(req, "action").trim(); const principal = readStringField(req, "principal", "electron-main"); ensureActiveSession(store, sessionId);
  if (!["electron-main", "agent-runtime"].includes(principal)) throw new PermissionDeniedError("unauthorized principal");
  if (!["navigate", "snapshot", "screenshot", "click", "fill", "evaluate", "console", "cdp"].includes(action)) throw new InvalidArgumentError(`unsupported browser action: ${action}`);
  verifyLease(store, { sessionId, turnId: readStringField(req, "turnId"), runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken") });
  const open = action === "navigate"; const inspect = ["snapshot", "screenshot", "console", "evaluate"].includes(action); const allowed = open ? [["browser.open", "browser.open"], ["open", "browser.open"], ["browser", "browser.open"]] : inspect ? [["browser.inspect", "browser.inspect"], ["inspect", "browser.inspect"], ["browser.control", "browser.control"], ["control", "browser.control"]] : [["browser.control", "browser.control"], ["control", "browser.control"]];
  const cap = open ? "browser.open" : inspect ? "browser.inspect" : "browser.control"; let target = action; let failure: Error | null = null;
  try { if (!allowed.some(([name, cls]) => store.queryOne("SELECT 1 FROM capability_grants WHERE session_id=? AND capability=? AND capability_class=? AND revoked=0 LIMIT 1", sessionId, name, cls))) throw new PermissionDeniedError(`capability ${cap} not granted`); if (open) { const session = readSessionRow(store, sessionId); const root = readString(session, "project_root"); const url = readStringField(req, "url").trim(); const path = readStringField(req, "path").trim(); if (!url && !path) throw new InvalidArgumentError("navigate requires url or path"); if (url) { const parsed = new URL(url); if (!["http:", "https:", "file:"].includes(parsed.protocol)) throw new InvalidArgumentError(`disallowed URL scheme: ${parsed.protocol.slice(0, -1)}`); if (parsed.protocol === "file:") { if (!root) throw new PermissionDeniedError("temporary session has no project workspace"); const candidate = resolve(fileURLToPath(parsed)); if (!isWithin(resolve(root), candidate)) throw new PermissionDeniedError("file target is outside project workspace"); target = `file://${candidate}`; } else { if (cloudMetadata(parsed.hostname)) throw new PermissionDeniedError("access to cloud metadata host is disallowed"); target = `${parsed.protocol}//${parsed.host}${parsed.pathname}`; } } else { if (!root) throw new PermissionDeniedError("temporary session has no project workspace"); const candidate = resolve(root, path); if (!isWithin(resolve(root), candidate)) throw new PermissionDeniedError("file target is outside project workspace"); target = path; } } } catch (error) { failure = error instanceof Error ? error : new Error(String(error)); }
  return store.withImmediateTransaction(() => { if (failure) { store.appendEvent("audit.browser.denied", sessionId, { principal, sessionId, action, requiredCapability: cap, target, toolCallId: readStringField(req, "toolCallId"), reason: failure.message.slice(0, 256) }); throw failure; } const admissionId = `adm_browser_${randomUUID().replaceAll("-", "")}`; const eventRevision = store.appendEvent("audit.browser.action", sessionId, { principal, sessionId, action, requiredCapability: cap, target, toolCallId: readStringField(req, "toolCallId"), admissionId }); return { admitted: true, sessionId, action, requiredCapability: cap, target, admissionId, eventRevision, errorCode: "" }; });
}

function recordArtifact(store: NodeHostStore, req: Record<string, unknown>) {
  const sessionId = readStringField(req, "sessionId"); ensureActiveSession(store, sessionId); const data = Buffer.from(req.data instanceof Uint8Array ? req.data : []); if (data.length > MAX_ARTIFACT) throw new InvalidArgumentError("Artifact exceeds the Read byte limit");
  const id = `artifact_${randomUUID().replaceAll("-", "")}`; const dir = join(dirname(store.dbPath), `${basename(store.dbPath)}.artifacts`); const temp = join(dir, `.partial-${randomUUID().replaceAll("-", "")}`); const dest = join(dir, id); let fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = -1; linkSync(temp, dest); chmodSync(dest, 0o400); store.withImmediateTransaction(() => { ensureActiveSession(store, sessionId); store.db.prepare("INSERT INTO artifacts VALUES (?, ?, 'electron-main', ?, ?, ?, ?)").run(id, sessionId, readStringField(req, "toolCallId"), data.length, createHash("sha256").update(data).digest("hex"), readStringField(req, "mediaType", "image/png")); }); return { id, sessionId, size: data.length, sha256: createHash("sha256").update(data).digest("hex"), mediaType: readStringField(req, "mediaType", "image/png") }; } catch (error) { unlinkIfExists(dest); throw error; } finally { if (fd >= 0) closeSync(fd); unlinkIfExists(temp); }
}

function readArtifact(store: NodeHostStore, req: Record<string, unknown>) {
  const sessionId = readStringField(req, "sessionId"); const id = readStringField(req, "artifactId"); ensureActiveSession(store, sessionId); if (!ARTIFACT_ID.test(id)) throw new InvalidArgumentError("Invalid Artifact identity"); const offset = readNumberField(req, "offset"); const length = readNumberField(req, "length"); if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > MAX_CHUNK) throw new InvalidArgumentError("Artifact range must be nonnegative and at most 65536 bytes"); const row = store.queryOne("SELECT * FROM artifacts WHERE id=? AND session_id=? AND principal='electron-main'", id, sessionId); if (!row) throw new PermissionDeniedError("Artifact is unavailable to this Session"); const fd = openSync(join(dirname(store.dbPath), `${basename(store.dbPath)}.artifacts`, id), constants.O_RDONLY | constants.O_NOFOLLOW); try { const stat = fstatSync(fd); const data = readFileSync(fd); if (!stat.isFile() || data.length !== readNumber(row, "size") || createHash("sha256").update(data).digest("hex") !== readString(row, "sha256")) throw new InvalidArgumentError("Artifact content is corrupted"); if (offset > data.length) throw new InvalidArgumentError("Artifact offset exceeds its size"); const selected = data.subarray(offset, offset + length); return { artifact: { id, sessionId, size: data.length, sha256: readString(row, "sha256"), mediaType: readString(row, "media_type") }, offset, data: selected, eof: offset + selected.length >= data.length }; } finally { closeSync(fd); }
}

function signalFor(call: grpc.ServerUnaryCall<unknown, unknown>) { const controller = new AbortController(); const abort = () => controller.abort(); call.once("cancelled", abort); call.once("close", abort); return { signal: controller.signal, cleanup: () => { call.off("cancelled", abort); call.off("close", abort); } }; }

export const registerNetworkBrowserModule: HostControlModule = (registry, context) => {
  for (const cap of ["network.outbound", "browser.open", "browser.inspect", "browser.control"]) registry.registerCapability(cap);
  const secrets = new NodeSecretStore(dirname(context.store.dbPath));
  registry.registerUnary("ExecuteNetworkRequest", (raw, call) => { const req = raw as Record<string, unknown>; const ctx = signalFor(call); return executeNetwork(context.store, secrets, req, ctx.signal).finally(ctx.cleanup); });
  registry.registerUnary("AdmitBrowserAction", (req) => browser(context.store, req as Record<string, unknown>));
  registry.registerUnary("RecordArtifact", (req) => recordArtifact(context.store, req as Record<string, unknown>));
  registry.registerUnary("ReadArtifact", (req) => readArtifact(context.store, req as Record<string, unknown>));
};

export { executeNetwork, browser as admitBrowserAction, recordArtifact, readArtifact };
