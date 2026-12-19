import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { InvalidArgumentError } from "./errors.js";
import { isActiveInProject, type ActivationScope } from "@loom/shared";
import { readRegularFileNoFollow } from "./path-safety.js";
import { readOwnField } from "./rpc-fields.js";
import type { HostControlModule } from "./rpc-registry.js";
import {
  MAX_SKILL_BYTES,
  MAX_SUBAGENT_BYTES,
  createOrUpdateAgent,
  createOrUpdateSkill,
  disabledBuiltins,
  findSkill,
  globalAgentsRoot,
  importSkill,
  listAgents,
  listSkills,
  parseDocument,
  removeSkill,
  safeTarget,
  setBuiltinEnabled,
  setCapabilityEnabled,
  setCapabilityScope,
  slug,
  stringField,
  transferSkill,
  validatedScope,
} from "./capability-documents.js";

export const registerCapabilityDocumentsModule: HostControlModule = (registry) => {
  registry.registerDesktopMethod("skills.active", (params) => {
    const project = stringField(params.projectPath, "projectPath");
    const merged = new Map(listSkills("global", project).map((item) => [item.name.toLowerCase(), item]));
    if (project) for (const item of listSkills("project", project)) merged.set(item.name.toLowerCase(), item);
    return { skills: [...merged.values()].filter((item) => isActiveInProject(item as { enabled: boolean; scope: ActivationScope }, project)).sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0) };
  });
  registry.registerDesktopMethod("skills.import", importSkill);
  registry.registerDesktopMethod("skills.remove", removeSkill);
  registry.registerDesktopMethod("skills.transfer", transferSkill);
  registry.registerDesktopMethod("skills.setScope", (params) => {
    const record = findSkill(stringField(params.id, "id"), undefined, "");
    if (!record) return { skill: null };
    const scope = validatedScope(params.scope);
    setCapabilityScope("skills", "global", record.id, scope, null);
    return { skill: { ...record, scope } };
  });
  registry.registerDesktopMethod("skills.setEnabled", (params) => {
    if (typeof params.enabled !== "boolean") throw new InvalidArgumentError("enabled must be a boolean");
    const record = findSkill(stringField(params.id, "id"), typeof params.level === "string" ? params.level : undefined, stringField(params.projectPath, "projectPath"));
    if (!record) return { skill: null };
    setCapabilityEnabled("skills", record.level, record.id, params.enabled, record.level === "global" ? stringField(params.projectPath, "projectPath") || null : record.projectPath);
    return { skill: { ...record, enabled: params.enabled } };
  });
  for (const [prefix, kind] of [["skills", "skill-builtins"], ["agents", "subagent-builtins"]]) {
    registry.registerDesktopMethod(`${prefix}.disabledBuiltins`, () => ({ disabled: disabledBuiltins(kind) }));
    registry.registerDesktopMethod(`${prefix}.setBuiltinEnabled`, (params) => {
      if (typeof params.enabled !== "boolean") throw new InvalidArgumentError("enabled must be a boolean");
      const id = stringField(params.id, "id");
      return setBuiltinEnabled(kind, prefix === "agents" ? slug(id, 40) : id, params.enabled);
    });
  }
  registry.registerDesktopMethod("agents.active", (params) => ({ subagents: listAgents().filter((item) => isActiveInProject(item as { enabled: boolean; scope: ActivationScope }, stringField(params.projectPath, "projectPath"))) }));
  for (const method of ["agents.read", "agents.remove", "agents.setEnabled", "agents.setScope"]) {
    registry.registerDesktopMethod(method, (params) => {
      const id = slug(stringField(params.id, "id"), 40);
      const record = listAgents().find((item) => item.id === id) ?? null;
      if (method === "agents.read") {
        const bytes = record ? readRegularFileNoFollow(String(record.path), MAX_SUBAGENT_BYTES) : null;
        return { subagent: bytes ? record : null, body: bytes ? parseDocument(bytes.toString("utf8")).body : null };
      }
      if (method === "agents.remove") {
        if (!record) return { ok: false };
        unlinkSync(safeTarget(join(globalAgentsRoot(), "subagents"), String(record.path), false));
        return { ok: true };
      }
      if (method === "agents.setEnabled") {
        if (typeof params.enabled !== "boolean") throw new InvalidArgumentError("enabled must be a boolean");
        if (record) {
          setCapabilityEnabled("subagents", "global", id, params.enabled, null);
          record.enabled = params.enabled;
        }
      }
      if (method === "agents.setScope") {
        if (!record) return { subagent: null };
        const scope = validatedScope(params.scope);
        setCapabilityScope("subagents", "global", id, scope, null);
        record.scope = scope;
      }
      return { subagent: record };
    });
  }
  registry.registerDesktopMethod("skills.list", (params) => ({
    skills: listSkills(String(readOwnField(params, "level") || "global"), String(readOwnField(params, "projectPath") || "")),
  }));
  registry.registerDesktopMethod("skills.read", (params) => {
    const requestedLevel = readOwnField(params, "level");
    const record = findSkill(String(readOwnField(params, "id") || ""), typeof requestedLevel === "string" ? requestedLevel : undefined, String(readOwnField(params, "projectPath") || ""));
    const body = record ? readRegularFileNoFollow(record.path, MAX_SKILL_BYTES)?.toString("utf8") : null;
    return { skill: record, body: body === null || body === undefined ? null : parseDocument(body).body };
  });
  registry.registerDesktopMethod("agents.list", () => ({ subagents: listAgents() }));
  registry.registerDesktopMethod("skills.create", (params) => createOrUpdateSkill("skills.create", params));
  registry.registerDesktopMethod("skills.update", (params) => createOrUpdateSkill("skills.update", params));
  registry.registerDesktopMethod("agents.create", (params) => createOrUpdateAgent("agents.create", params));
  registry.registerDesktopMethod("agents.update", (params) => createOrUpdateAgent("agents.update", params));
};
