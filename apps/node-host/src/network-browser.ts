import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveCredential } from "./credentials.js";
import { classifyDnsAnswers, isGlobalAddress, isLoopbackAddress } from "./network-address.js";
import { CancelledError, DeadlineExceededError, FailedPreconditionError, InvalidArgumentError, NotFoundError, PermissionDeniedError, UnavailableError } from "./errors.js";
import { readNumberField, readStringField } from "./rpc-fields.js";
import type { HostControlModule, UnaryRpcContext } from "./rpc-registry.js";
import { NodeSecretStore } from "./secrets.js";
import { ensureActiveSession, readSessionRow } from "./sessions.js";
import type { NodeHostStore } from "./store.js";
import { readNumber, readString } from "./store.js";
import { verifyTurnLease, verifyTurnLeaseLocked } from "./turn-leases.js";
import { isSensitivePath } from "./workspace-search.js";

const MAX_RESPONSE = 4 * 1024 * 1024;
const MAX_DNS_ADDRESSES = 16;
const MAX_TIMEOUT = 120_000;
function isSensitiveHeader(name: string): boolean {
  return ["authorization", "proxy-authorization", "cookie", "set-cookie"].includes(name.toLowerCase())
    || /(?:api[-_]?key|token|secret|credential)/i.test(name);
}


function cloudMetadata(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return ["169.254.169.254", "100.100.100.200", "metadata.google.internal", "metadata", "instance-data", "fd00:ec2::254", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe"].includes(normalized);
}

async function resolveDialAddress(url: URL, destinations: string[]): Promise<{ address: string; family: number }> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const explicitlyAllowedLoopback = (target: URL) => {
    const targetHost = target.hostname.toLowerCase();
    const normalizedHost = targetHost.replace(/^\[|\]$/g, "");
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    return destinations.some((destination) => {
      const item = destination.trim().toLowerCase();
      if (item.startsWith("*.")) return false;
      return item === targetHost || item === normalizedHost
        || item === `${targetHost}:${port}` || item === `${normalizedHost}:${port}`;
    });
  };
  if (family !== 0) {
    if (!isGlobalAddress(hostname) && !(isLoopbackAddress(hostname) && explicitlyAllowedLoopback(url))) throw new PermissionDeniedError("resolved destination is not public");
    return { address: hostname, family };
  }
  let addresses: Array<{ address: string; family: number }>;
  try { addresses = await lookup(hostname, { all: true, verbatim: true }); } catch { throw new UnavailableError("DNS resolution failed"); }
  const verdict = classifyDnsAnswers(addresses.map(({ address }) => address), explicitlyAllowedLoopback(url), MAX_DNS_ADDRESSES);
  if (verdict === "empty" || verdict === "too-many") throw new UnavailableError("DNS resolution returned too many addresses");
  if (verdict === "non-global") throw new PermissionDeniedError("resolved destination is not public");
  return addresses[0];
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function verifyLease(store: NodeHostStore, input: { sessionId: string; turnId: string; runtimeGeneration: number; owner: string; leaseToken: string }): void {
  if (!input.turnId) return;
  try {
    verifyTurnLease(store, { ...input, createFenceError: (code) => new PermissionDeniedError(code) });
  } catch (error) {
    if (error instanceof FailedPreconditionError) throw new PermissionDeniedError(error.message);
    throw error;
  }
}

function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new CancelledError("operation cancelled");
}

function auditUrl(raw: string, redactPath = false): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    if (redactPath) url.pathname = "/[redacted]";
    return url.toString().slice(0, 512);
  } catch {
    return "[invalid URL]";
  }
}

function networkGrant(store: NodeHostStore, sessionId: string): boolean {
  return store.queryOne("SELECT 1 FROM capability_grants WHERE session_id = ? AND capability = 'network.outbound' AND capability_class = 'network.outbound' AND revoked = 0 LIMIT 1", sessionId) !== null;
}

function once(url: URL, dial: { address: string; family: number }, method: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<{ status: number; headers: Record<string, string>; data: Buffer; truncated: boolean }> {
  return new Promise((resolveResponse, rejectResponse) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)({ protocol: url.protocol, hostname: url.hostname, port: url.port || undefined, path: `${url.pathname || "/"}${url.search}`, method, headers, signal, lookup: (_hostname, options, callback) => {
      if (options.all) callback(null, [dial]);
      else callback(null, dial.address, dial.family);
    } }, (response) => {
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
  const sessionId = readStringField(req, "sessionId"); const urlText = readStringField(req, "url"); const principal = readStringField(req, "principal") || "electron-main";
  checkCancelled(signal);
  ensureActiveSession(store, sessionId);
  if (!["electron-main", "agent-runtime"].includes(principal) && !principal.startsWith("mcp:")) throw new PermissionDeniedError("unauthorized principal");
  const turnId = readStringField(req, "turnId");
  if (principal !== "electron-main" && !turnId) throw new PermissionDeniedError("TURN_LEASE: runtime network requests require a turn lease");
  verifyLease(store, { sessionId, turnId, runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken") });
  const idempotencyKey = readStringField(req, "idempotencyKey");
  const requestHash = idempotencyKey ? store.commandRequestHash(idempotencyKey, { sessionId, url: urlText, method: readStringField(req, "method") || "GET", headers: req.headers, body: readStringField(req, "body"), redirectPolicy: readStringField(req, "redirectPolicy") || "follow", allowedDestinations: req.allowedDestinations, timeoutMs: readNumberField(req, "timeoutMs", 15000) || 15000, credentialId: readStringField(req, "credentialId"), credentialPurpose: readStringField(req, "credentialPurpose"), idempotencyKey }) : "";
  let credentialRef = ""; let credentialPurpose = ""; let credentialSecret = ""; let redirects = 0;
  let dispatched = false;
  try {
    if (!networkGrant(store, sessionId)) throw new PermissionDeniedError("capability network.outbound not granted");
    const headers = { ...(req.headers && typeof req.headers === "object" ? req.headers as Record<string, string> : {}) };
    const sensitiveValues = Object.entries(headers).filter(([key]) => isSensitiveHeader(key)).flatMap(([key, value]) => {
      const token = /^(?:authorization|proxy-authorization)$/i.test(key) ? value.trim().split(/\s+/, 2)[1] : "";
      return token ? [value, token] : [value];
    });
    const credentialId = readStringField(req, "credentialId");
    if (credentialId) { const cred = resolveCredential(store, secrets, { sessionId, credentialId, purpose: readStringField(req, "credentialPurpose"), turnId: readStringField(req, "turnId"), runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken"), principal }); credentialSecret = cred.secretValue; if (!Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${credentialSecret}`; credentialPurpose = readStringField(req, "credentialPurpose") || cred.purpose; credentialRef = `credential:${credentialId}`; }
    const cached = store.readIdempotentResult(idempotencyKey, requestHash, sessionId); if (cached) return cached;
    let current = new URL(urlText); if (!["http:", "https:"].includes(current.protocol)) throw new InvalidArgumentError("only http(s) URLs allowed");
    if (current.username || current.password) throw new InvalidArgumentError("URL credentials are disallowed");
    if (cloudMetadata(current.hostname)) throw new PermissionDeniedError("egress to cloud metadata host is disallowed");
    const destinations = Array.isArray(req.allowedDestinations) ? req.allowedDestinations.filter((value): value is string => typeof value === "string") : [];
    const allowed = (url: URL) => destinations.length === 0 || destinations.some((raw) => { const item = raw.trim().toLowerCase(); const host = url.hostname.toLowerCase(); const normalizedHost = host.replace(/^\[|\]$/g, ""); return item.startsWith("*.") ? host === item.slice(2) || host.endsWith(`.${item.slice(2)}`) : item.includes(":") ? item === host || item === normalizedHost || `${host}:${url.port}` === item || `${normalizedHost}:${url.port}` === item : host === item || normalizedHost === item; });
    if (!allowed(current)) throw new PermissionDeniedError(`destination ${current.hostname.toLowerCase()} not allowed by network policy`);
    const requestedTimeoutMs = readNumberField(req, "timeoutMs", 15000);
    const timeoutMs = requestedTimeoutMs === 0 ? 15000 : requestedTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT) throw new InvalidArgumentError("timeout is outside limits");
    const method = (readStringField(req, "method") || "GET").toUpperCase();
    if (!/^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]{0,31}$/.test(method)) throw new InvalidArgumentError("invalid HTTP method");
    const redirectPolicy = readStringField(req, "redirectPolicy") || "follow";
    if (!["follow", "error"].includes(redirectPolicy)) throw new InvalidArgumentError("invalid redirect policy");
    const body = readStringField(req, "body");
    if (Buffer.byteLength(body, "utf8") > 1024 * 1024) throw new InvalidArgumentError("request body exceeds limit");
    if (Object.keys(headers).length > 64 || Object.entries(headers).some(([key, value]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || typeof value !== "string") || Object.entries(headers).reduce((total, [key, value]) => total + Buffer.byteLength(key) + Buffer.byteLength(value), 0) > 16 * 1024) throw new InvalidArgumentError("request headers exceed limits");
    const controller = new AbortController(); let timedOut = false; const cancel = () => controller.abort(); signal.addEventListener("abort", cancel, { once: true }); const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try { while (true) { if (controller.signal.aborted) throw timedOut ? new DeadlineExceededError("network request timed out") : new CancelledError("network request cancelled"); const dial = await resolveDialAddress(current, destinations); checkCancelled(signal); if (!networkGrant(store, sessionId)) throw new PermissionDeniedError("capability network.outbound not granted"); let response; try { dispatched = true; response = await once(current, dial, method, headers, body, controller.signal); } catch { if (controller.signal.aborted) throw timedOut ? new DeadlineExceededError("network request timed out") : new CancelledError("network request cancelled"); throw new UnavailableError("network connection failed"); }
      const location = response.headers.location; if (response.status >= 300 && response.status <= 399 && redirectPolicy === "error") throw new InvalidArgumentError("REDIRECT_DISALLOWED: net.fetch redirect policy refused a 3xx response");
      if (response.status >= 300 && response.status <= 399 && location && redirectPolicy === "follow") { if (redirects >= 5) throw new UnavailableError("TOO_MANY_REDIRECTS: too many redirects"); const next = new URL(location, current); if (next.username || next.password) throw new PermissionDeniedError("redirect URL credentials are disallowed"); if (!["http:", "https:"].includes(next.protocol)) throw new PermissionDeniedError("redirect to non-http(s) URL disallowed"); if (cloudMetadata(next.hostname)) throw new PermissionDeniedError("egress to cloud metadata host is disallowed"); if (!allowed(next)) throw new PermissionDeniedError(`redirect to unauthorized destination ${next.hostname.toLowerCase()} refused`); if (next.origin !== current.origin) { if (body) throw new PermissionDeniedError("cross-origin redirect with request body is disallowed"); for (const key of Object.keys(headers)) if (isSensitiveHeader(key)) delete headers[key]; } current = next; redirects++; continue; }
      const secretsToRedact = [...sensitiveValues, credentialSecret].filter(Boolean);
      const redact = (value: string) => secretsToRedact.reduce((result, secret) => result.replaceAll(secret, "[redacted]"), value);
      const responseHeaders = Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, isSensitiveHeader(key) ? "[redacted]" : redact(value)]));
      const responseBody = response.data.toString("utf8");
      const result = { status: response.status, headers: responseHeaders, body: redact(responseBody), finalUrl: current.toString(), redirectCount: redirects, truncated: response.truncated, resultHash: createHash("sha256").update(response.data).digest("hex"), errorCode: "" };
      checkCancelled(signal);
      let commitError: Error | null = null;
      store.withImmediateTransaction(() => {
        const turnId = readStringField(req, "turnId");
        if (turnId) {
          const check = verifyTurnLeaseLocked(store, { sessionId, turnId, runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken"), createFenceError: code => new PermissionDeniedError(code) });
          if (!check.ok) { commitError = check.error; return; }
        }
        if (!networkGrant(store, sessionId)) { commitError = new PermissionDeniedError("capability network.outbound not granted"); return; }
        checkCancelled(signal);
        store.appendEvent("audit.network.request", sessionId, { principal, sessionId, turnId, url: auditUrl(urlText, true), method, status: response.status, decision: "allowed", credentialRef, credentialPurpose, redirectCount: redirects, bytes: response.data.length });
        store.writeIdempotentResult(idempotencyKey, requestHash, result, sessionId);
      });
      if (commitError) throw commitError;
      return result;
    } } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
  } catch (error) {
    const decision = error instanceof CancelledError ? "cancelled" : error instanceof DeadlineExceededError && dispatched ? "timed_out" : "denied";
    store.withImmediateTransaction(() => store.appendEvent("audit.network.request", sessionId, {
      principal, sessionId, turnId, url: auditUrl(urlText, true),
      method: (readStringField(req, "method") || "GET").toUpperCase(), status: 0,
      decision, outcome: dispatched ? "unknown" : "denied", credentialRef, credentialPurpose,
      redirectCount: redirects, bytes: 0,
      reason: dispatched ? "request failed after dispatch; remote outcome unknown"
        : error instanceof PermissionDeniedError || error instanceof InvalidArgumentError ? error.message.slice(0, 256) : "request failed",
    }));
    throw error;
  }
}

function browser(store: NodeHostStore, req: Record<string, unknown>, signal: AbortSignal): Record<string, unknown> {
  checkCancelled(signal);
  const sessionId = readStringField(req, "sessionId"); const action = readStringField(req, "action").trim(); const principal = readStringField(req, "principal") || "electron-main"; ensureActiveSession(store, sessionId);
  if (!["electron-main", "agent-runtime"].includes(principal)) throw new PermissionDeniedError("unauthorized principal");
  if (!["navigate", "snapshot", "screenshot", "click", "fill", "evaluate", "console", "cdp"].includes(action)) throw new InvalidArgumentError(`unsupported browser action: ${action}`);
  const turnId = readStringField(req, "turnId");
  if (principal === "agent-runtime" && !turnId) throw new PermissionDeniedError("TURN_LEASE: runtime browser actions require a turn lease");
  verifyLease(store, { sessionId, turnId, runtimeGeneration: readNumberField(req, "runtimeGeneration"), owner: readStringField(req, "owner"), leaseToken: readStringField(req, "leaseToken") });
  const open = action === "navigate"; const inspect = ["snapshot", "screenshot", "console", "evaluate"].includes(action); const allowed = open ? [["browser.open", "browser.open"], ["open", "browser.open"], ["browser", "browser.open"]] : inspect ? [["browser.inspect", "browser.inspect"], ["inspect", "browser.inspect"], ["browser.control", "browser.control"], ["control", "browser.control"]] : [["browser.control", "browser.control"], ["control", "browser.control"]];
  const cap = open ? "browser.open" : inspect ? "browser.inspect" : "browser.control"; let target = action; let failure: Error | null = null;
  try { if (!allowed.some(([name, cls]) => store.queryOne("SELECT 1 FROM capability_grants WHERE session_id=? AND capability=? AND capability_class=? AND revoked=0 LIMIT 1", sessionId, name, cls))) throw new PermissionDeniedError(`capability ${cap} not granted`); if (open) { const session = readSessionRow(store, sessionId); const root = readString(session, "project_root"); const url = readStringField(req, "url").trim(); const path = readStringField(req, "path").trim(); if (Boolean(url) === Boolean(path)) throw new InvalidArgumentError("navigate requires exactly one of url or path"); if (url) { const parsed = new URL(url); if (!["http:", "https:", "file:"].includes(parsed.protocol)) throw new InvalidArgumentError(`disallowed URL scheme: ${parsed.protocol.slice(0, -1)}`); if (parsed.protocol === "file:") { if (!root) throw new PermissionDeniedError("temporary session has no project workspace"); const candidate = realpathSync(resolve(fileURLToPath(parsed))); if (!isWithin(realpathSync(resolve(root)), candidate)) throw new PermissionDeniedError("file target is outside project workspace"); if (isSensitivePath(candidate)) throw new PermissionDeniedError("sensitive file targets are disallowed"); target = pathToFileURL(candidate).href; } else { if (cloudMetadata(parsed.hostname)) throw new PermissionDeniedError("access to cloud metadata host is disallowed"); target = `${parsed.protocol}//${parsed.host}${parsed.pathname}`; } } else { if (!root) throw new PermissionDeniedError("temporary session has no project workspace"); const candidate = realpathSync(resolve(root, path)); if (!isWithin(realpathSync(resolve(root)), candidate)) throw new PermissionDeniedError("file target is outside project workspace"); if (isSensitivePath(candidate)) throw new PermissionDeniedError("sensitive file targets are disallowed"); target = pathToFileURL(candidate).href; } } } catch (error) { failure = error instanceof Error ? error : new Error(String(error)); }
  checkCancelled(signal);
  const audit = { principal, sessionId, turnId, action, requiredCapability: cap, target: open ? auditUrl(target) : target };
  const result = store.withImmediateTransaction(() => {
    checkCancelled(signal);
    if (failure) {
      store.appendEvent("audit.browser.denied", sessionId, { ...audit, toolCallId: readStringField(req, "toolCallId"), reason: failure.message.slice(0, 256) });
      return null;
    }
    const admissionId = "adm_browser_" + randomUUID().replaceAll("-", "");
    const eventRevision = store.appendEvent("audit.browser.action", sessionId, { ...audit, admissionId });
    return { admitted: true, sessionId, action, requiredCapability: cap, target, admissionId, eventRevision, errorCode: "" };
  });
  if (failure) throw failure;
  if (!result) throw new Error("browser admission result missing");
  return result;
}


export const registerNetworkBrowserModule: HostControlModule = (registry, context) => {
  for (const cap of ["network.outbound", "browser.open", "browser.inspect", "browser.control"]) registry.registerCapability(cap);
  const secrets = new NodeSecretStore(dirname(context.store.dbPath));
  registry.registerUnary("ExecuteNetworkRequest", (req, rpc = { signal: new AbortController().signal }) => executeNetwork(context.store, secrets, req as Record<string, unknown>, rpc.signal));
  registry.registerUnary("AdmitBrowserAction", (req, rpc = { signal: new AbortController().signal }) => browser(context.store, req as Record<string, unknown>, rpc.signal));
};

export { browser as admitBrowserAction, executeNetwork };
