/**
 * Automatic session titles have two layers: the Host derives a deterministic
 * title from the first prompt so a new session is readable offline, and an
 * optional title plugin may later upgrade it with a model-composed title.
 * These tests lock both halves and the boundary between them.
 */
import { readMainSource, readStoreSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import i18n from "i18next";
import { catalogs } from "@pi-desktop/i18n";
import {
  isDefaultSessionTitle,
  promptFallbackSessionTitle,
  untitledTaskTitle,
} from "../src/lib/session-title-utils.ts";

// The helper reads the app's i18n singleton, so initialize it with the real
// English catalog instead of leaving `t()` returning keys.
await i18n.init({
  lng: "en",
  resources: { en: { translation: catalogs.en } },
});
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [api, protocol, queueSlice, main, store] = await Promise.all([
  read("../src/lib/api.ts"),
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/stores/slices/queue-slice.ts"),
  readMainSource(),
  readStoreSource(),
]);

test("the first prompt becomes an immediate title, collapsed and capped", () => {
  assert.equal(promptFallbackSessionTitle("  Fix\n the\tlogin  ", "New task"), "Fix the login");
  assert.equal(promptFallbackSessionTitle("p".repeat(60), "New task"), "p".repeat(48));
  assert.equal(promptFallbackSessionTitle("   ", "New task"), "New task");
  assert.equal(promptFallbackSessionTitle("界".repeat(60), "New task"), "界".repeat(48));
});

test("the fallback only fires for a still-untitled session the owning host can title", () => {
  assert.equal(isDefaultSessionTitle(promptFallbackSessionTitle("Fix login", "New task")), false);
  assert.equal(isDefaultSessionTitle(untitledTaskTitle()), true);
  // A placeholder is recognized in every shipped locale, not just the active one.
  for (const placeholder of [
    "새 작업",
    "新建任務",
    "Tarefa sem título",
    "Yeni görev",
    "New chat",
  ]) {
    assert.equal(isDefaultSessionTitle(placeholder), true, placeholder);
  }
  assert.match(queueSlice, /isDefaultSessionTitle\(current\?\.title\)/);
  assert.match(queueSlice, /current\?\.source !== "pi-native"/);
  assert.match(queueSlice, /api\s+\.deriveSessionTitle\(sessionId, nextTitle\)/);
  assert.match(queueSlice, /if \(!isDefaultSessionTitle\(nextTitle\)\)/);
});

test("the fallback travels through the existing IPC bridge", async () => {
  assert.match(protocol, /sessionDeriveTitle: "pi-desktop\/session\/deriveTitle"/);
  assert.match(api, /invoke<\{ updated: boolean \}>\(IPC\.invoke\.sessionDeriveTitle, id, title\)/);
  assert.match(main, /handle\(IPC\.invoke\.sessionDeriveTitle/);
  assert.match(main, /host\.call\("session\.deriveTitle", \{ id, title \}\)/);

  const pythonRpc = await read("../../python-host/pi_host/rpc.py");
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const untitled = String(catalog?.chat?.untitledTask ?? "").trim().toLowerCase();
    const newChat = String(catalog?.nav?.newChat ?? "").trim().toLowerCase();
    assert.ok(
      untitled && pythonRpc.includes(`"${untitled}"`),
      `python-host rpc.py DEFAULT_SESSION_TITLES missing ${locale} chat.untitledTask (${untitled})`,
    );
    assert.ok(
      newChat && pythonRpc.includes(`"${newChat}"`),
      `python-host rpc.py DEFAULT_SESSION_TITLES missing ${locale} nav.newChat (${newChat})`,
    );
  }
});

test("automatic AI titles stay plugin-owned", () => {
  assert.doesNotMatch(api, /summarizeSessionTitle/);
  assert.doesNotMatch(store, /triggerAutoTitleSummarization/);
  assert.doesNotMatch(main, /IPC\.invoke\.sessionSummarizeTitle/);
});

test("the German, French and Spanish placeholders are recognized as default titles (#1755)", async (t) => {
  // The renderer lowercases chat.untitledTask before persisting; the host
  // list and this legacy set must recognize those forms or auto-titling
  // never runs in those locales. nav.newChat resolves through the same
  // two-sided comparison.
  const locales = [
    ["de", "Neue Aufgabe", "Neuer Chat"],
    ["fr", "Nouvelle tâche", "Nouvelle discussion"],
    ["es", "Nueva tarea", "Nuevo chat"],
  ];
  for (const [locale, untitled, newChat] of locales) {
    assert.equal(
      catalogs[locale].chat.untitledTask,
      untitled,
      `${locale} catalog must still own its untitledTask label`,
    );
    assert.equal(
      catalogs[locale].nav.newChat,
      newChat,
      `${locale} catalog must still own its newChat label`,
    );
    assert.equal(isDefaultSessionTitle(untitled), true, `${locale} untitledTask`);
    assert.equal(
      isDefaultSessionTitle(untitled.toLowerCase()),
      true,
      `${locale} untitledTask lowercased`,
    );
    assert.equal(isDefaultSessionTitle(newChat), true, `${locale} newChat`);
    assert.equal(
      isDefaultSessionTitle(newChat.toLowerCase()),
      true,
      `${locale} newChat lowercased`,
    );
  }

});
