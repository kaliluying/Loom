import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import {
  bindingForCustomModel,
  normalizeEndpointUrl,
  type ModelBinding,
  type ProviderCreateInput,
  type ThinkingLevel,
} from "@pi-desktop/shared";
import type {
  PluginMigrationImportOutcome,
  PluginMigrationMcpImportInput,
  PluginMigrationMcpItem,
  PluginMigrationProviderImportInput,
  PluginMigrationProviderItem,
  PluginMigrationScanConsentInput,
  PluginMigrationScanConsentResult,
  PluginMigrationSkillImportInput,
  PluginMigrationSkillItem,
} from "@pi-desktop/plugin-sdk";
import {
  KNOWN_MIGRATION_SOURCES,
  type PluginMigrationConsentRequest,
} from "../plugin-migration-consent.js";

const MAX_CONSENT_SOURCES = 16;
const MAX_BATCH_ITEMS = 64;
const MAX_NAME_LENGTH = 80;
const MAX_STRING_LENGTH = 4096;

export type MigrationHostCall = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
) => Promise<T>;

export type PluginMigrationServiceDeps = {
  callHost: MigrationHostCall;
  requestConsent: (request: PluginMigrationConsentRequest) => Promise<boolean>;
  refreshUserMcp?: () => Promise<unknown>;
  onProvidersImported?: (pluginId: string) => void;
  onMcpImported?: (pluginId: string) => void;
  onSkillsImported?: (pluginId: string) => void;
  log?: (level: "info" | "warn", message: string, data?: Record<string, unknown>) => void;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  allowedSkillRoots?: (projectPath?: string) => string[];
};

function apiError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isExistsError(message: string): boolean {
  return /already exists/i.test(message);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "unknown error";
  }
}

function sanitizeSecret(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function existingProviderMatchKey(input: {
  baseUrl?: string | null;
  apiStyle?: string | null;
  vendorKey?: string | null;
}): string {
  const url = normalizeEndpointUrl(input.baseUrl ?? undefined);
  const style = (input.apiStyle ?? "").trim().toLowerCase();
  if (url) return `url:${url}|${style}`;
  return `vendor:${(input.vendorKey ?? "custom").trim().toLowerCase()}|${style}`;
}

function importCredentialsMatch(
  left: { secretValue?: string; hasSecret?: boolean },
  right: { secretValue?: string; hasSecret?: boolean },
): boolean {
  const leftSecret = sanitizeSecret(left.secretValue);
  const rightSecret = sanitizeSecret(right.secretValue);
  if (leftSecret || rightSecret) return leftSecret === rightSecret;
  return left.hasSecret !== true && right.hasSecret !== true;
}

function providerMatchesExisting(
  candidate: {
    baseUrl?: string | null;
    apiStyle?: string | null;
    vendorKey?: string | null;
    secretValue?: string;
    hasSecret?: boolean;
  },
  existing: Array<{
    baseUrl?: string | null;
    apiStyle?: string | null;
    vendorKey?: string | null;
    secretValue?: string;
    hasSecret?: boolean;
  }>,
): boolean {
  const key = existingProviderMatchKey(candidate);
  return existing.some(
    (row) =>
      existingProviderMatchKey(row) === key &&
      importCredentialsMatch(candidate, row),
  );
}

function normalizeStringRecord(
  raw: unknown,
  field: string,
  maxEntries = 64,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("INVALID_ARGUMENT", `${field} must be an object`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > maxEntries) {
    throw apiError("LIMIT_EXCEEDED", `${field} exceeds ${maxEntries} entries`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (typeof v !== "string") {
      throw apiError("INVALID_ARGUMENT", `${field}.${k} must be a string`);
    }
    if (k.length > 256 || v.length > MAX_STRING_LENGTH) {
      throw apiError("LIMIT_EXCEEDED", `${field}.${k} is too long`);
    }
    out[k] = v;
  }
  return out;
}

function normalizeProviderModels(raw: unknown): ModelBinding[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw apiError("INVALID_ARGUMENT", "provider.models must be an array");
  }
  if (raw.length > MAX_BATCH_ITEMS) {
    throw apiError("LIMIT_EXCEEDED", `provider.models exceeds ${MAX_BATCH_ITEMS} entries`);
  }
  const models: ModelBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw apiError("INVALID_ARGUMENT", "provider.models entries must be objects");
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || id.length > 256) {
      throw apiError("INVALID_ARGUMENT", "provider.models[].id must be a non-empty string");
    }
    const input = Array.isArray(rec.input)
      ? rec.input.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image")
      : undefined;
    const base = bindingForCustomModel(id);
    models.push({
      ...base,
      ...(typeof rec.name === "string" && rec.name.trim() ? { alias: rec.name.trim() } : {}),
      ...(typeof rec.reasoning === "boolean"
        ? { thinkingLevels: rec.reasoning ? (["medium"] as ThinkingLevel[]) : [] }
        : {}),
      ...(input?.includes("image") ? { supportsImages: true } : {}),
      ...(typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow)
        ? { contextWindow: rec.contextWindow, contextWindowSource: "user" as const }
        : {}),
      ...(typeof rec.maxTokens === "number" && Number.isFinite(rec.maxTokens)
        ? { maxTokens: rec.maxTokens, maxTokensSource: "user" as const }
        : {}),
    });
  }
  return models;
}

type NormalizedProviderItem = Omit<PluginMigrationProviderItem, "models"> & {
  models?: ModelBinding[];
};

function normalizeProviderItem(raw: unknown): NormalizedProviderItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("INVALID_ARGUMENT", "provider entry must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw apiError("INVALID_ARGUMENT", "provider.name must be 1..80 characters");
  }
  const baseUrl =
    typeof rec.baseUrl === "string" && rec.baseUrl.trim() ? rec.baseUrl.trim() : undefined;
  const vendorKey =
    typeof rec.vendorKey === "string" && rec.vendorKey.trim() ? rec.vendorKey.trim() : undefined;
  if (!baseUrl && !vendorKey) {
    throw apiError("INVALID_ARGUMENT", "provider requires baseUrl or vendorKey");
  }
  const apiStyle =
    typeof rec.apiStyle === "string" && rec.apiStyle.trim() ? rec.apiStyle.trim() : undefined;
  const defaultModelId =
    typeof rec.defaultModelId === "string" && rec.defaultModelId.trim()
      ? rec.defaultModelId.trim()
      : undefined;
  const models = normalizeProviderModels(rec.models);
  const headers = normalizeStringRecord(rec.headers, "provider.headers", 32);
  const secretValue = sanitizeSecret(rec.secretValue);
  const supportsReasoning =
    typeof rec.supportsReasoning === "boolean" ? rec.supportsReasoning : undefined;
  return {
    name,
    ...(baseUrl ? { baseUrl } : {}),
    ...(vendorKey ? { vendorKey } : {}),
    ...(apiStyle ? { apiStyle } : {}),
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(models ? { models } : {}),
    ...(headers ? { headers } : {}),
    ...(secretValue ? { secretValue } : {}),
    ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
  };
}

function normalizeMcpItem(raw: unknown): PluginMigrationMcpItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("INVALID_ARGUMENT", "server entry must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!id || id.length > 128) {
    throw apiError("INVALID_ARGUMENT", "server.id must be 1..128 characters");
  }
  if (rec.transport !== "stdio" && rec.transport !== "http") {
    throw apiError("INVALID_ARGUMENT", "server.transport must be stdio or http");
  }
  const command =
    typeof rec.command === "string" && rec.command.trim() ? rec.command.trim() : undefined;
  const url = typeof rec.url === "string" && rec.url.trim() ? rec.url.trim() : undefined;
  if (rec.transport === "stdio" && !command) {
    throw apiError("INVALID_ARGUMENT", "stdio server requires command");
  }
  if (rec.transport === "http" && !url) {
    throw apiError("INVALID_ARGUMENT", "http server requires url");
  }
  const args = Array.isArray(rec.args)
    ? rec.args.map((arg) => {
        if (typeof arg !== "string") {
          throw apiError("INVALID_ARGUMENT", "server.args entries must be strings");
        }
        return arg;
      })
    : undefined;
  return {
    id,
    transport: rec.transport,
    ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
    ...(typeof rec.description === "string" && rec.description.trim()
      ? { description: rec.description.trim() }
      : {}),
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(rec.env !== undefined ? { env: normalizeStringRecord(rec.env, "server.env") } : {}),
    ...(url ? { url } : {}),
    ...(rec.headers !== undefined
      ? { headers: normalizeStringRecord(rec.headers, "server.headers", 32) }
      : {}),
    ...(typeof rec.disabled === "boolean" ? { disabled: rec.disabled } : {}),
  };
}

function normalizeSkillItem(raw: unknown): PluginMigrationSkillItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError("INVALID_ARGUMENT", "skill entry must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  const sourcePath = typeof rec.sourcePath === "string" ? rec.sourcePath.trim() : "";
  const rootDir =
    typeof rec.rootDir === "string" && rec.rootDir.trim() ? rec.rootDir.trim() : undefined;
  if (!id || id.length > 128 || !name || name.length > 128) {
    throw apiError("INVALID_ARGUMENT", "skill id and name are required");
  }
  if (rec.shape !== "file" && rec.shape !== "dir") {
    throw apiError("INVALID_ARGUMENT", "skill.shape must be file or dir");
  }
  if (!sourcePath || sourcePath.length > MAX_STRING_LENGTH) {
    throw apiError("INVALID_ARGUMENT", "skill.sourcePath is required");
  }
  return {
    id,
    name,
    shape: rec.shape,
    sourcePath,
    ...(rootDir ? { rootDir } : {}),
    ...(typeof rec.description === "string" && rec.description.trim()
      ? { description: rec.description.trim() }
      : {}),
  };
}

function resolveRealOrSelf(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideRoot(targetPath: string, rootPath: string): boolean {
  const target = resolveRealOrSelf(targetPath);
  const root = resolveRealOrSelf(rootPath);
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function createPluginMigrationService(deps: PluginMigrationServiceDeps) {
  const grantedSourcesByPlugin = new Map<string, Set<string>>();

  const defaultSkillRoots = (projectPath?: string): string[] => {
    const home = deps.homeDir ?? os.homedir();
    const env = deps.env ?? process.env;
    const agentsOverride = env.PI_DESKTOP_AGENTS_DIR?.trim();
    const piSkills = agentsOverride
      ? path.join(agentsOverride, "skills")
      : path.join(home, ".agents", "skills");
    const roots = [
      path.join(home, ".claude", "skills"),
      piSkills,
      path.join(home, ".pi", "agent", "skills"),
      path.join(home, ".pi", "skills"),
    ];
    if (projectPath) {
      roots.push(
        path.join(projectPath, ".claude", "skills"),
        path.join(projectPath, ".agents", "skills"),
      );
    }
    return roots;
  };

  const hasScanConsent = (pluginId: string): boolean => {
    const granted = grantedSourcesByPlugin.get(pluginId);
    return Boolean(granted && granted.size > 0);
  };

  return {
    revokeConsent(pluginId: string): void {
      grantedSourcesByPlugin.delete(pluginId);
    },

    hasScanConsent,

    async requestExternalScanConsent(
      pluginId: string,
      pluginName: string,
      rawInput: unknown,
    ): Promise<PluginMigrationScanConsentResult> {
      if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
        throw apiError("INVALID_ARGUMENT", "scan consent input must be an object");
      }
      const rawSources = (rawInput as PluginMigrationScanConsentInput).sources;
      if (!Array.isArray(rawSources) || rawSources.length === 0) {
        throw apiError("INVALID_ARGUMENT", "sources must be a non-empty array");
      }
      if (rawSources.length > MAX_CONSENT_SOURCES) {
        throw apiError("LIMIT_EXCEEDED", `sources exceeds ${MAX_CONSENT_SOURCES} entries`);
      }
      const sources: string[] = [];
      const seen = new Set<string>();
      for (const entry of rawSources) {
        if (typeof entry !== "string" || !Object.hasOwn(KNOWN_MIGRATION_SOURCES, entry)) {
          throw apiError("INVALID_ARGUMENT", `unknown migration source: ${String(entry)}`);
        }
        if (!seen.has(entry)) {
          seen.add(entry);
          sources.push(entry);
        }
      }

      const granted = grantedSourcesByPlugin.get(pluginId);
      if (granted && sources.every((source) => granted.has(source))) {
        return { granted: true };
      }

      const approved = await deps.requestConsent({ pluginId, pluginName, sources });
      if (!approved) {
        return { granted: false };
      }
      const next = granted ?? new Set<string>();
      for (const source of sources) next.add(source);
      grantedSourcesByPlugin.set(pluginId, next);
      return { granted: true };
    },

    async importProviders(
      pluginId: string,
      rawInput: unknown,
    ): Promise<PluginMigrationImportOutcome> {
      if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
        throw apiError("INVALID_ARGUMENT", "providers input must be an object");
      }
      const rawProviders = (rawInput as PluginMigrationProviderImportInput).providers;
      if (!Array.isArray(rawProviders)) {
        throw apiError("INVALID_ARGUMENT", "providers must be an array");
      }
      if (rawProviders.length > MAX_BATCH_ITEMS) {
        throw apiError("LIMIT_EXCEEDED", `providers exceeds ${MAX_BATCH_ITEMS} entries`);
      }
      const items = rawProviders.map(normalizeProviderItem);
      if (items.length === 0) {
        return { imported: 0, skipped: 0, failed: 0, results: [] };
      }

      const existing = await deps.callHost<{
        providers?: Array<{
          id: string;
          baseUrl?: string | null;
          apiStyle?: string | null;
          vendorKey?: string | null;
          hasSecret?: boolean;
        }>;
      }>("providers.list", { includeDisabled: true });

      // Resolve existing API keys exclusively inside Electron Main so
      // same-endpoint profiles stay distinct without exposing secrets to plugins.
      const known: Array<{
        baseUrl?: string | null;
        apiStyle?: string | null;
        vendorKey?: string | null;
        secretValue?: string;
        hasSecret?: boolean;
      }> = await Promise.all(
        (existing.providers ?? []).map(async (provider) => {
          let secretValue: string | undefined;
          if (provider.hasSecret) {
            try {
              secretValue = (
                await deps.callHost<{ value?: string }>("providers.getSecret", {
                  id: provider.id,
                })
              ).value;
            } catch {
              // Fail closed: keep profile distinct if existing secret cannot be read.
            }
          }
          return { ...provider, secretValue };
        }),
      );

      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const results: PluginMigrationImportOutcome["results"] = [];
      let firstImported:
        | { id: string; defaultModelId?: string; models?: Array<{ id: string }> }
        | undefined;

      for (const [index, item] of items.entries()) {
        const hasSecret = Boolean(item.secretValue);
        if (
          providerMatchesExisting(
            {
              baseUrl: item.baseUrl ?? null,
              apiStyle: item.apiStyle ?? null,
              vendorKey: item.vendorKey ?? null,
              secretValue: item.secretValue,
              hasSecret,
            },
            known,
          )
        ) {
          skipped += 1;
          results.push({ index, status: "skipped", reason: "exists" });
          continue;
        }
        const createInput: ProviderCreateInput = {
          name: item.name,
          vendorKey: item.vendorKey ?? "custom",
          type: "openai_compatible",
          protocol: "openai_compatible",
          baseUrl: item.baseUrl,
          authKind: "api_key_and_base_url",
          models: item.models,
          defaultModelId: item.defaultModelId ?? item.models?.[0]?.id,
          secretValue: item.secretValue,
          headers: item.headers,
          apiStyle: (item.apiStyle as ProviderCreateInput["apiStyle"]) ?? "chat_completions",
          supportsReasoning: item.supportsReasoning,
        };
        try {
          const created = await deps.callHost<{
            provider: { id: string; defaultModelId?: string; models?: Array<{ id: string }> };
          }>("providers.create", createInput as unknown as Record<string, unknown>);
          imported += 1;
          known.push({
            baseUrl: item.baseUrl ?? null,
            apiStyle: item.apiStyle ?? null,
            vendorKey: item.vendorKey ?? null,
            secretValue: item.secretValue,
            hasSecret,
          });
          firstImported ??= created.provider;
          results.push({ index, status: "imported", id: created.provider.id });
        } catch (error) {
          failed += 1;
          results.push({ index, status: "failed", error: describeError(error) });
          deps.log?.("warn", "plugin migration provider import failed", {
            pluginId,
            name: item.name,
            hasSecret,
            error: describeError(error),
          });
        }
      }

      if (firstImported) {
        try {
          const settings = await deps.callHost<{
            defaultProviderId?: string;
            defaultThinkingLevel?: ThinkingLevel;
          }>("settings.get");
          if (!settings?.defaultProviderId) {
            await deps.callHost("settings.set", {
              defaultProviderId: firstImported.id,
              defaultModelId:
                firstImported.models?.[0]?.id ?? firstImported.defaultModelId,
            });
          }
        } catch (error) {
          deps.log?.("warn", "plugin migration default provider not set", {
            pluginId,
            error: describeError(error),
          });
        }
      }

      if (imported > 0) {
        deps.onProvidersImported?.(pluginId);
      }

      return { imported, skipped, failed, results };
    },

    async importMcpServers(
      pluginId: string,
      rawInput: unknown,
    ): Promise<PluginMigrationImportOutcome> {
      if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
        throw apiError("INVALID_ARGUMENT", "mcp import input must be an object");
      }
      const rec = rawInput as PluginMigrationMcpImportInput;
      const level = rec.level ?? "global";
      if (level !== "global" && level !== "project") {
        throw apiError("INVALID_ARGUMENT", "level must be global or project");
      }
      const projectPath =
        level === "project" && typeof rec.projectPath === "string" && rec.projectPath.trim()
          ? rec.projectPath.trim()
          : undefined;
      if (level === "project" && !projectPath) {
        throw apiError("INVALID_ARGUMENT", "projectPath is required when importing project-level MCP servers");
      }
      if (!Array.isArray(rec.servers)) {
        throw apiError("INVALID_ARGUMENT", "servers must be an array");
      }
      if (rec.servers.length > MAX_BATCH_ITEMS) {
        throw apiError("LIMIT_EXCEEDED", `servers exceeds ${MAX_BATCH_ITEMS} entries`);
      }
      const items = rec.servers.map(normalizeMcpItem);

      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const results: PluginMigrationImportOutcome["results"] = [];

      for (const [index, item] of items.entries()) {
        const server: Record<string, unknown> = {
          id: item.id,
          level,
          ...(projectPath ? { projectPath } : {}),
          transport: item.transport,
          ...(item.label !== undefined ? { label: item.label } : {}),
          ...(item.description !== undefined ? { description: item.description } : {}),
          ...(item.command !== undefined ? { command: item.command } : {}),
          ...(item.args !== undefined ? { args: item.args } : {}),
          ...(item.env !== undefined ? { env: item.env } : {}),
          ...(item.url !== undefined ? { url: item.url } : {}),
          ...(item.headers !== undefined ? { headers: item.headers } : {}),
        };
        try {
          await deps.callHost("mcp.upsert", { server });
          if (item.disabled === true) {
            await deps.callHost("mcp.setEnabled", {
              id: item.id,
              level,
              ...(projectPath ? { projectPath } : {}),
              enabled: false,
            });
          }
          imported += 1;
          results.push({ index, status: "imported", id: item.id });
        } catch (error) {
          const message = describeError(error);
          if (isExistsError(message)) {
            skipped += 1;
            results.push({ index, status: "skipped", id: item.id, reason: "exists" });
          } else {
            failed += 1;
            results.push({ index, status: "failed", id: item.id, error: message });
          }
        }
      }

      if (imported > 0) {
        await deps.refreshUserMcp?.().catch(() => undefined);
        deps.onMcpImported?.(pluginId);
      }

      return { imported, skipped, failed, results };
    },

    async importSkills(
      pluginId: string,
      rawInput: unknown,
    ): Promise<PluginMigrationImportOutcome> {
      if (!hasScanConsent(pluginId)) {
        throw apiError(
          "PERMISSION_DENIED",
          "External scan consent is required before importing skills",
        );
      }
      if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
        throw apiError("INVALID_ARGUMENT", "skill import input must be an object");
      }
      const rec = rawInput as PluginMigrationSkillImportInput;
      const level = rec.level ?? "global";
      if (level !== "global" && level !== "project") {
        throw apiError("INVALID_ARGUMENT", "level must be global or project");
      }
      const mode = rec.mode ?? "copy";
      if (mode !== "copy" && mode !== "link") {
        throw apiError("INVALID_ARGUMENT", "mode must be copy or link");
      }
      const projectPath =
        level === "project" && typeof rec.projectPath === "string" && rec.projectPath.trim()
          ? rec.projectPath.trim()
          : undefined;
      if (level === "project" && !projectPath) {
        throw apiError(
          "INVALID_ARGUMENT",
          "projectPath is required when importing project-level skills",
        );
      }
      if (!Array.isArray(rec.skills)) {
        throw apiError("INVALID_ARGUMENT", "skills must be an array");
      }
      if (rec.skills.length > MAX_BATCH_ITEMS) {
        throw apiError("LIMIT_EXCEEDED", `skills exceeds ${MAX_BATCH_ITEMS} entries`);
      }
      const items = rec.skills.map(normalizeSkillItem);
      const allowedRoots = (deps.allowedSkillRoots ?? defaultSkillRoots)(projectPath);

      let imported = 0;
      let skipped = 0;
      let failed = 0;
      const results: PluginMigrationImportOutcome["results"] = [];

      for (const [index, item] of items.entries()) {
        const importPath = item.shape === "dir" ? (item.rootDir ?? item.sourcePath) : item.sourcePath;
        if (!path.isAbsolute(importPath) || !allowedRoots.some((root) => isInsideRoot(importPath, root))) {
          failed += 1;
          results.push({
            index,
            status: "failed",
            id: item.id,
            error: "skill path must reside inside an authorized external skill directory",
          });
          continue;
        }
        try {
          await deps.callHost("skills.import", {
            path: importPath,
            id: item.id,
            name: item.name,
            level,
            mode,
            shape: item.shape,
            ...(item.description !== undefined ? { description: item.description } : {}),
            ...(projectPath !== undefined ? { projectPath } : {}),
          });
          imported += 1;
          results.push({ index, status: "imported", id: item.id });
        } catch (error) {
          const message = describeError(error);
          if (isExistsError(message)) {
            skipped += 1;
            results.push({ index, status: "skipped", id: item.id, reason: "exists" });
          } else {
            failed += 1;
            results.push({ index, status: "failed", id: item.id, error: message });
          }
        }
      }

      if (imported > 0) {
        deps.onSkillsImported?.(pluginId);
      }

      return { imported, skipped, failed, results };
    },
  };
}
