import assert from "node:assert/strict";
import test from "node:test";
import {
  childExitHex,
  childExitLabel,
  childExitUnsigned,
  netFetchAuditEntry,
} from "../electron/main/plugin-host-notes.ts";

test("a Windows fault prints as the unsigned code and hex", () => {
  assert.equal(childExitUnsigned(-1073741819), 0xc0000005);
  assert.equal(childExitHex(-1073741819), "0xC0000005");
  assert.equal(childExitLabel(-1073741819), "exit code 3221225477 (0xC0000005)");
  assert.equal(childExitHex(1), undefined);
  assert.equal(childExitLabel(Number.NaN), "exit code unknown");
});

test("retry-after is recorded only on a failed fetch", () => {
  const headers = { "Retry-After": "3", "retry-after-ms": "250" };
  assert.equal(netFetchAuditEntry("p", "https://x", 429, headers).retryAfter, "250");
  assert.equal(netFetchAuditEntry("p", "https://x", 200, headers).ok, true);
  assert.equal("retryAfter" in netFetchAuditEntry("p", "https://x", 200, headers), false);
});
