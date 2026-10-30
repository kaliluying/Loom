import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { ToolDetailBlocks } from "../../src/components/ToolDetails";
import { buildToolPresentation } from "../../src/lib/tool-presentation";
import { api } from "../../src/lib/api";
import "../../src/styles/tokens.css";
import "../../src/styles/messages.css";
import "../../src/styles/ui-kit.css";

await i18n.use(initReactI18next).init({
  lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

const calls = [];
let respond;
window.piDesktop = {
  platform: "darwin", on() { return () => {}; },
  invoke(channel, input) {
    check(channel === IPC.invoke.toolReadArtifact, "unexpected IPC channel");
    calls.push(input);
    return respond(input);
  },
};
const root = createRoot(document.getElementById("root"));
const artifact = {
  id: "artifact-a", sessionId: "message-session", size: 65_538,
  sha256: "a".repeat(64), mediaType: "text/plain; charset=utf-8",
};
function render(metadata = artifact, preview = '  <img src=x onerror="throw 1"> preview\n') {
  flushSync(() => root.render(React.createElement(ToolDetailBlocks, {
    blocks: buildToolPresentation({
      toolName: "Read",
      toolResult: { details: { artifact: metadata }, content: [{ type: "text", text: preview }] },
    }),
  })));
}
function check(condition, message) { if (!condition) throw new Error(message); }
const element = (name) => document.querySelector(`[data-testid="tool-artifact-${name}"]`);
const frame = () => new Promise(requestAnimationFrame);
async function settle() { await frame(); await frame(); }
async function until(predicate, message) {
  for (let n = 0; n < 120; n += 1) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(message);
}
function result(metadata, offset, bytes, eof) {
  const dataBase64 = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
  return { ok: true, data: { artifact: metadata, offset, dataBase64, eof } };
}

window.toolArtifactProbe = async () => {
  render();
  await settle();
  check(!document.querySelector("img"), "preview must stay plain text");
  check(element("read").textContent.trim() === "Read artifact", "accessible initial action missing");
  check(element("preview").dataset.sessionId === "message-session", "message scope missing");
  check(calls.length === 0, "must not auto-load an artifact");

  let resolveFirst;
  respond = () => new Promise((resolve) => { resolveFirst = resolve; });
  flushSync(() => { element("read").click(); element("read").click(); });
  check(calls.length === 1 && element("read").disabled, "duplicate read was not blocked");
  check(JSON.stringify(calls[0]) === JSON.stringify({
    sessionId: "message-session", artifactId: "artifact-a", offset: 0, length: 65_536,
  }), "read did not use metadata scope and bounded length");
  const first = new Uint8Array(65_536).fill(65);
  first[65_535] = 0xe2;
  resolveFirst(result(artifact, 0, first, false));
  await until(() => element("chunk"), "first chunk did not render");
  check(!element("chunk").textContent.includes("\ufffd"), "split UTF-8 was corrupted");
  check(element("read").textContent.trim() === "Read next chunk", "next action missing");
  check(document.documentElement.scrollWidth <= window.innerWidth, "artifact overflowed viewport");
  respond = async () => result(artifact, 65_536, [0x82, 0xac], true);
  flushSync(() => element("read").click());
  await until(() => element("chunk").textContent === "\u20ac", "chunk was appended or UTF-8 tail was lost");
  check(calls[1].offset === 65_536, "next read used character offset");
  check(element("range").textContent.includes("65536–65538"), "byte range missing");
  check(element("read").disabled && element("read").textContent.trim() === "End of artifact", "EOF is not disabled");

  const scoped = { ...artifact, sessionId: "other-message-session", size: 3 };
  render(scoped);
  await settle();
  check(!element("chunk") && !element("read").disabled, "scope switch retained loaded state");
  let resolveOld;
  respond = () => new Promise((resolve) => { resolveOld = resolve; });
  flushSync(() => element("read").click());
  render({ ...scoped, id: "artifact-b" });
  await settle();
  resolveOld(result(scoped, 0, [111, 108, 100], true));
  await settle();
  check(!element("chunk") && !element("error"), "stale request updated another artifact");
  respond = async () => ({ ok: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "Not enabled" } });
  flushSync(() => element("read").click());
  await until(() => element("error"), "unavailable error not visible");
  check(!element("read").disabled, "failed read cannot retry");
  check(element("error").getAttribute("role") === "alert", "read error is not accessible");
  const current = { ...scoped, id: "artifact-b" };
  respond = async () => result({ ...current, sessionId: "wrong-session" }, 0, [98, 97, 100], true);
  flushSync(() => element("read").click());
  await settle();
  check(element("error") && !element("chunk"), "cross-session response was accepted");
  respond = async () => result({ ...current, sha256: "b".repeat(64) }, 0, [98, 97, 100], true);
  flushSync(() => element("read").click());
  await settle();
  check(element("error") && !element("chunk"), "changed artifact metadata was accepted");
  respond = async () => result(current, 0, [110, 101, 119], true);
  flushSync(() => element("read").click());
  await until(() => element("chunk")?.textContent === "new", "retry did not recover");
  check(!element("error"), "successful retry retained error");

  const binary = { ...artifact, id: "binary", size: 4, mediaType: "application/octet-stream" };
  render(binary, "00 ff 3c 3e");
  await settle();
  respond = async () => result(binary, 0, [0, 255, 60, 62], true);
  flushSync(() => element("read").click());
  await until(() => element("chunk"), "binary chunk did not render");
  check(element("chunk").textContent === "AP88Pg==", "binary was decoded as text");
  check(!document.querySelector("img, object, iframe, embed"), "artifact created active content");

  render({ ...artifact, sessionId: "" });
  await settle();
  check(element("error") && !element("read"), "invalid metadata exposed retrieval");
  const before = calls.length;
  for (const input of [
    { sessionId: "s", artifactId: "a", offset: 0, length: 65_537 },
    { sessionId: "s", artifactId: "a", offset: -1, length: 1 },
  ]) {
    let rejected = false;
    try { await api.readToolArtifact(input); } catch { rejected = true; }
    check(rejected, "invalid request accepted");
  }
  check(calls.length === before, "invalid request reached IPC");
  render(artifact);
  await settle();
  let resolveUnmounted;
  respond = () => new Promise((resolve) => { resolveUnmounted = resolve; });
  flushSync(() => element("read").click());
  flushSync(() => root.unmount());
  resolveUnmounted(result(artifact, 0, first, false));
  await settle();
  check(!element("preview"), "late result remounted disposed UI");
  return { passed: true };
};
