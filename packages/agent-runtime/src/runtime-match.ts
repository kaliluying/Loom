import type {
  CommandShellOption,
  Mode,
  Risk,
  SessionThinkingLevel,
  SubagentDefinition,
  TrustedExtensionSpec,
} from "@loom/shared";
import { providerHeadersEqual } from "./provider-headers.js";
import { clampThinkingLevel } from "./thinking-level.js";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import type { ProjectInstructions } from "./project-instructions.js";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

export type PluginToolDef = {
  mcpServerId?: string;
  name: string;
  description?: string;
  parameters?: unknown;
  outputSchema?: unknown;
  risk?: Risk;
  planSafeActions?: readonly string[];
};

export type RuntimeMatchConfig = {
  mode: Mode;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  trustedExtensions?: TrustedExtensionSpec[];
  customSystemPrompt?: CustomSystemPrompt;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  workspaceRoot?: string;
  commandShell: CommandShellOption;
  subagents?: SubagentDefinition[];
  hostTaskLeases?: boolean;
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
};

export type RuntimeMatchDigest = {
  providerThinkingLevelsKey: string;
  providerModelConfigJson: string;
  pluginToolsJson: string;
  commandShellJson: string;
  baseProjectInstructionsJson: string;
  customSystemPromptJson: string;
  projectMemory: string;
  projectPath: string;
  workspaceRoot: string;
  subagentsJson: string;
  hostTaskLeases: boolean;
  subagentProvidersJson: string;
  subagentModelKeysJson: string;
  trustedExtensionIdsKey: string;
};

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function trustedExtensionIds(specs: readonly TrustedExtensionSpec[]): string {
  return specs.map((spec) => spec.id).sort().join("\n");
}

function thinkingLevelsKey(levels: readonly string[] | undefined): string {
  return [...(levels ?? ["off"])].sort().join(",");
}

function sortedPluginToolsJson(tools: readonly PluginToolDef[] | undefined): string {
  if (!tools?.length) return "[]";
  return safeJson([...tools].sort((a, b) => a.name.localeCompare(b.name)));
}

export function buildRuntimeMatchDigest(input: {
  provider: RuntimeProviderConfig;
  pluginTools: readonly PluginToolDef[];
  commandShell: CommandShellOption;
  baseProjectInstructions: ProjectInstructions | undefined;
  customSystemPrompt: CustomSystemPrompt | undefined;
  projectMemory: string | undefined;
  projectPath: string | undefined;
  workspaceRoot: string | undefined;
  subagents: readonly SubagentDefinition[];
  hostTaskLeases: boolean;
  subagentProviders: Record<string, RuntimeProviderConfig>;
  subagentModelKeys: Iterable<string>;
  trustedExtensionSpecs: readonly TrustedExtensionSpec[];
}): RuntimeMatchDigest {
  return {
    providerThinkingLevelsKey: thinkingLevelsKey(input.provider.supportedThinkingLevels),
    providerModelConfigJson: safeJson(input.provider.modelConfig ?? null),
    pluginToolsJson: sortedPluginToolsJson(input.pluginTools),
    commandShellJson: safeJson(input.commandShell),
    baseProjectInstructionsJson: safeJson(input.baseProjectInstructions ?? null),
    customSystemPromptJson: safeJson(input.customSystemPrompt ?? null),
    projectMemory: input.projectMemory ?? "",
    projectPath: input.projectPath ?? "",
    workspaceRoot: input.workspaceRoot ?? "",
    subagentsJson: safeJson(input.subagents),
    hostTaskLeases: input.hostTaskLeases,
    subagentProvidersJson: safeJson(input.subagentProviders),
    subagentModelKeysJson: safeJson([...input.subagentModelKeys].sort()),
    trustedExtensionIdsKey: trustedExtensionIds(input.trustedExtensionSpecs),
  };
}

export function withUpdatedProviderDigest(
  digest: RuntimeMatchDigest,
  provider: RuntimeProviderConfig,
): RuntimeMatchDigest {
  return {
    ...digest,
    providerThinkingLevelsKey: thinkingLevelsKey(provider.supportedThinkingLevels),
    providerModelConfigJson: safeJson(provider.modelConfig ?? null),
  };
}

export function matchesRuntimeDigest(
  digest: RuntimeMatchDigest,
  current: {
    mode: Mode;
    thinkingLevel: ReturnType<typeof clampThinkingLevel>;
    provider: RuntimeProviderConfig;
  },
  config: RuntimeMatchConfig,
): boolean {
  // Check cheap scalars first so mismatched prompts short-circuit before serializing structures.
  if (current.mode !== config.mode) return false;
  if (digest.hostTaskLeases !== (config.hostTaskLeases === true)) return false;
  if (digest.projectMemory !== (config.projectMemory?.trim() ?? "")) return false;
  if (digest.projectPath !== (config.projectPath?.trim() ?? "")) return false;
  if (digest.workspaceRoot !== (config.workspaceRoot?.trim() ?? "")) return false;
  if (current.thinkingLevel !== clampThinkingLevel(config.provider, config.thinkingLevel)) {
    return false;
  }

  const extensionAgentMatches =
    Boolean(current.provider.extensionAgentKey) &&
    current.provider.extensionAgentKey === config.provider.extensionAgentKey &&
    current.provider.modelId === config.provider.modelId;
  if (!extensionAgentMatches) {
    if (
      current.provider.id !== config.provider.id ||
      current.provider.modelId !== config.provider.modelId ||
      (current.provider.baseUrl ?? "") !== (config.provider.baseUrl ?? "") ||
      current.provider.apiKey !== config.provider.apiKey ||
      current.provider.authKind !== config.provider.authKind ||
      (current.provider.apiStyle ?? "") !== (config.provider.apiStyle ?? "") ||
      current.provider.supportsReasoning !== config.provider.supportsReasoning ||
      !providerHeadersEqual(current.provider.headers, config.provider.headers) ||
      digest.providerThinkingLevelsKey !== thinkingLevelsKey(config.provider.supportedThinkingLevels) ||
      digest.providerModelConfigJson !== safeJson(config.provider.modelConfig ?? null)
    ) {
      return false;
    }
  }

  return (
    digest.trustedExtensionIdsKey === trustedExtensionIds(config.trustedExtensions ?? []) &&
    digest.pluginToolsJson === sortedPluginToolsJson(config.pluginTools) &&
    digest.commandShellJson === safeJson(config.commandShell) &&
    digest.baseProjectInstructionsJson === safeJson(config.projectInstructions ?? null) &&
    digest.customSystemPromptJson === safeJson(config.customSystemPrompt ?? null) &&
    digest.subagentsJson === safeJson(config.subagents ?? []) &&
    digest.subagentProvidersJson === safeJson(config.subagentProviders ?? {}) &&
    digest.subagentModelKeysJson === safeJson([...new Set(config.subagentModelKeys ?? [])].sort())
  );
}
