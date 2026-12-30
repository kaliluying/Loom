import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { autoAllowsTool, resolvePermissionMode } = await import("../electron/main/tool-permission-policy.ts");

const lowRisk = ["Read", "Glob", "Grep"];
const others = ["Write", "Edit", "Bash", "Browser", "plugin_tool", "mcp_server_tool"];

test("low-risk tools never ask, in every mode", () => {
  for (const mode of ["ask", "accept-edits", "auto", "inherit", ""]) {
    for (const tool of lowRisk) assert.equal(autoAllowsTool(tool, mode), true, `${tool} under ${mode}`);
  }
});

test("ask asks for everything that is not low-risk", () => {
  for (const tool of others) assert.equal(autoAllowsTool(tool, "ask"), false, tool);
});

test("accept-edits allows only file edits", () => {
  assert.equal(autoAllowsTool("Write", "accept-edits"), true);
  assert.equal(autoAllowsTool("Edit", "accept-edits"), true);
  for (const tool of ["Bash", "Browser", "plugin_tool", "mcp_server_tool"]) {
    assert.equal(autoAllowsTool(tool, "accept-edits"), false, tool);
  }
});

test("auto allows everything", () => {
  for (const tool of [...lowRisk, ...others]) assert.equal(autoAllowsTool(tool, "auto"), true, tool);
});

test("an unresolved inherit falls back to asking", () => {
  for (const tool of others) assert.equal(autoAllowsTool(tool, "inherit"), false, tool);
});

test("the effective mode follows chip, column, global default, then ask", () => {
  assert.equal(resolvePermissionMode({ sessionMetaPermissionMode: "auto", sessionPermissionMode: "ask" }), "auto");
  assert.equal(resolvePermissionMode({ sessionPermissionMode: "accept-edits", globalDefault: "auto" }), "accept-edits");
  assert.equal(resolvePermissionMode({ globalDefault: "auto" }), "auto");
  assert.equal(resolvePermissionMode({}), "ask");
  // `inherit` is the absence of an override, not a mode.
  assert.equal(resolvePermissionMode({ sessionMetaPermissionMode: "inherit", globalDefault: "auto" }), "auto");
  assert.equal(resolvePermissionMode({ sessionMetaPermissionMode: "", sessionPermissionMode: null }), "ask");
});

test("Computer Use observe tools are low-risk and ComputerGrant never auto-allows", () => {
  for (const mode of ["ask", "accept-edits", "auto", "inherit", ""]) {
    for (const tool of ["ComputerPermissions", "ComputerListApps", "ComputerAppState"]) {
      assert.equal(autoAllowsTool(tool, mode), true, `${tool} under ${mode}`);
    }
    assert.equal(autoAllowsTool("ComputerGrant", mode), false, `ComputerGrant must prompt under ${mode}`);
  }
  assert.equal(autoAllowsTool("ComputerClick", "ask"), false);
  assert.equal(autoAllowsTool("ComputerClick", "accept-edits"), false);
  assert.equal(autoAllowsTool("ComputerClick", "auto"), true);
});
