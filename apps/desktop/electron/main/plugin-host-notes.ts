/**
 * Host notes for plugin network calls and child-process exits.
 * Labels only: the runtime still decides what to do with them.
 */
/**
 * The delay a response advertises, verbatim — the value a plugin has to parse
 * itself. `retry-after-ms` wins over `retry-after`, the same precedence the
 * runtime's provider retry uses.
 */
export function retryAfterHeader(headers: Record<string, string>): string | undefined {
  let seconds: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "retry-after-ms") return value;
    if (lower === "retry-after") seconds ??= value;
  }
  return seconds;
}

/**
 * The audit entry for one completed `pi.net.fetch`. The response itself is
 * passed to the plugin untouched, so the entry reports the upstream status
 * verbatim: a 4xx/5xx is a failed call (`ok: false`), and that failed call
 * records the delay it advertised instead of a bare `429`. The host never
 * retries the plugin's request — retry and backoff are the plugin's own policy
 * (`docs/spec/07-plugins/03-plugin-api.md` §7) — so this is observability, not
 * a behaviour change: no field beyond these, and never a header set or a body.
 */
export function netFetchAuditEntry(
  pluginId: string,
  url: string,
  status: number,
  headers: Record<string, string>,
): Record<string, unknown> {
  const retryAfter = status < 400 ? undefined : retryAfterHeader(headers);
  return {
    pluginId,
    api: "net.fetch",
    ok: status < 400,
    ts: Date.now(),
    url,
    status,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

/** Convert Electron's signed Windows status into the process's unsigned code. */
export function childExitUnsigned(code: number): number {
  if (!Number.isFinite(code)) return code;
  return code < 0 ? code + 0x1_0000_0000 : code;
}

/** Hex form for Windows hard-fault codes, when the status is in that range. */
export function childExitHex(code: number): string | undefined {
  const unsigned = childExitUnsigned(code);
  if (!Number.isFinite(unsigned) || unsigned < 0x8000_0000 || unsigned > 0xffff_ffff) {
    return undefined;
  }
  return `0x${unsigned.toString(16).toUpperCase()}`;
}

/**
 * `exit code N`, plus the unsigned hex form in the range a Windows process
 * reports for a hard fault. Electron hands `code` through as a signed int, so
 * `-1073741819` is the same value as `0xC0000005`; printing both keeps the
 * number usable without interpreting what it means.
 */
export function childExitLabel(code: number): string {
  if (!Number.isFinite(code)) return "exit code unknown";
  const unsigned = childExitUnsigned(code);
  const hex = childExitHex(code);
  return `exit code ${unsigned}${hex ? ` (${hex})` : ""}`;
}

export type RateWindow = { windowStart: number; count: number };

/** True once a rolling window has passed its budget. The map is updated in place. */
export function rateWindowExceeded(
  windows: Map<string, RateWindow>,
  key: string,
  now: number,
  windowMs: number,
  maxCount: number,
): boolean {
  const current = windows.get(key);
  if (!current || now - current.windowStart >= windowMs) {
    windows.set(key, { windowStart: now, count: 1 });
    return false;
  }
  current.count += 1;
  return current.count > maxCount;
}
