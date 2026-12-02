import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = new URL(".", import.meta.url);
const read = (path) => readFileSync(fileURLToPath(new URL(path, here)), "utf8");
const settingsPage = read("../src/features/settings/SettingsPage.tsx");
const settingsSearch = read("../src/lib/settings-search.ts");
const modelPage = read("../src/components/settings/ModelConfigPage.tsx");
const skillsPage = read("../src/components/settings/AgentSkillsPage.tsx");
const mcpPage = read("../src/components/settings/AgentMcpPage.tsx");
const apiSource = read("../src/lib/api.ts");
const protocolSource = read("../../../packages/shared/src/protocol.ts");

test("settings no longer embeds Core external importer panels or toggle buttons", () => {
  assert.doesNotMatch(settingsSearch, /id:\s*"import"|importModelsTitle|importAgentSkillsTitle|importAgentMcpTitle/);
  assert.doesNotMatch(settingsPage, /ImportSection|tab === "import"/);

  for (const source of [modelPage, skillsPage, mcpPage]) {
    assert.doesNotMatch(source, /ImportToggleButton/);
    assert.doesNotMatch(source, /ModelConfigImportPanel|AgentSkillImportPanel|AgentMcpImportPanel/);
    assert.doesNotMatch(source, /import-inline-workbench|import-panel/);
  }
});

test("legacy external import IPC channels and api methods are removed while manual MCP/skill imports remain", () => {
  for (const token of [
    "scanImportSessions",
    "runImportSessions",
    "scanImportModelConfigs",
    "runImportModelConfigs",
    "scanExternalMcp",
    "runExternalMcpImport",
    "scanExternalSkills",
    "runExternalSkillsImport",
  ]) {
    assert.doesNotMatch(apiSource, new RegExp(token));
  }

  for (const channel of [
    "sessionImportScan",
    "sessionImportRun",
    "modelConfigImportScan",
    "modelConfigImportRun",
    "mcpImportScan",
    "mcpImportRun",
    "skillImportScan",
    "skillImportRun",
  ]) {
    assert.doesNotMatch(protocolSource, new RegExp(`\\b${channel}\\b`));
  }

  // Manual MCP JSON import and manual skill file/folder import stay in Core.
  assert.match(apiSource, /importMcpServers/);
  assert.match(apiSource, /importUserSkill/);
  assert.match(skillsPage, /importSkillFile/);
  assert.match(skillsPage, /importSkillDir/);
});
