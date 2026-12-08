import type { PluginNetFetchInput, PluginNetFetchResult } from "@loom/plugin-sdk";

/** A single HTTP exchange. Transports must honor manual redirects and abort. */
export type PluginFetchTransport = (url: string, init: RequestInit) => Promise<Response>;

export const MAX_FETCH_BODY_BYTES = 10 * 1024 * 1024;
const MIN_FETCH_TIMEOUT_MS = 100;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_TIMEOUT_MS = 120_000;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
]);

export function parseFetchRedirect(value: unknown): "follow" | "error" | "manual" {
  if (value === undefined) return "follow";
  if (value === "follow" || value === "error" || value === "manual") return value;
  throw failure("INVALID_ARGUMENT", "redirect must be follow, error, or manual");
}

function failure(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function clampTimeoutMs(rawTimeoutMs: unknown): number {
  if (typeof rawTimeoutMs !== "number" || !Number.isFinite(rawTimeoutMs)) {
    return DEFAULT_FETCH_TIMEOUT_MS;
  }
  return Math.min(MAX_FETCH_TIMEOUT_MS, Math.max(MIN_FETCH_TIMEOUT_MS, rawTimeoutMs));
}

function stripSensitiveHeadersForRedirect(
  headers: HeadersInit | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const filtered: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) filtered[key] = value;
    });
    return filtered;
  }
  const entries = Array.isArray(headers) ? headers : Object.entries(headers);
  for (const [key, value] of entries) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      filtered[key] = String(value);
    }
  }
  return filtered;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw failure("RESPONSE_TOO_LARGE", `net.fetch response exceeded ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw failure("RESPONSE_TOO_LARGE", `net.fetch response exceeded ${maxBytes} bytes`);
  }
  return text;
}

/** One deadline and one policy owner for every transport and redirect hop. */
export async function pluginNetFetch(
  input: PluginNetFetchInput,
  assertEgress: (url: string) => void,
  transport: PluginFetchTransport = fetch,
): Promise<{ url: string; result: PluginNetFetchResult }> {
  const redirect = parseFetchRedirect(input.redirect);
  if (!/^https?:\/\//i.test(input.url)) {
    throw failure("INVALID_ARGUMENT", "only http(s) URLs allowed");
  }
  assertEgress(input.url);
  const controller = new AbortController();
  const timeoutMs = clampTimeoutMs(input.timeoutMs);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = input.url;
    let requestHeaders: HeadersInit | undefined = input.headers;
    for (let hop = 0; ; hop += 1) {
      const currentOrigin = new URL(url).origin;
      const res = await transport(url, {
        method: input.method ?? "GET",
        headers: requestHeaders,
        body: input.body,
        redirect: "manual",
        signal: controller.signal,
      });
      const isRedirect = res.status >= 300 && res.status <= 399;
      const location = res.headers.get("location");
      if (isRedirect && redirect === "error") {
        await res.body?.cancel();
        throw failure("REDIRECT_DISALLOWED", "net.fetch redirect policy refused a 3xx response");
      }
      if (isRedirect && redirect === "follow" && location) {
        await res.body?.cancel();
        if (hop >= 5) throw failure("UNAVAILABLE", "too many redirects");
        const nextUrl = new URL(location, url);
        if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
          throw failure("INVALID_ARGUMENT", "only http(s) URLs allowed");
        }
        url = nextUrl.toString();
        assertEgress(url);
        if (nextUrl.origin !== currentOrigin) {
          requestHeaders = stripSensitiveHeadersForRedirect(requestHeaders);
        }
        continue;
      }
      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => { headers[key] = value; });
      const bodyText = await readBoundedResponseText(res, MAX_FETCH_BODY_BYTES);
      return { url, result: { status: res.status, headers, bodyText } };
    }
  } catch (error) {
    if (controller.signal.aborted) throw failure("TIMEOUT", "net.fetch timed out");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
