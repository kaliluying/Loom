import { subagentModelKey, type SubagentDefinition } from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "./provider-binding.js";

export const DELEGATION_MODEL_OPT_IN_GUIDANCE =
  'To authorize a model override, open Settings → Models, edit the service or account, expand its model Advanced settings, enable "Available for AI delegation", and save. Use an exact key from the delegation catalog; never guess a provider/model key.';
export const DELEGATION_DEFAULT_MODEL_GUIDANCE =
  "Omit the `model` parameter on Task to use the definition's default model, or inherit the parent conversation's selected model when no default is pinned. Repeating the definition's own Default model key is the same as omitting `model`.";

/** The delegation model bindings one session runtime holds (ADR 0089). */
export type DelegationModels = {
  /** Keys enabled for Task.model at launch. */
  enabledKeys: Set<string>;
  /** Launch catalog resolved per `providerId/modelId` key. */
  pinned: Record<string, RuntimeProviderConfig>;
  /** Overrides Electron main authorized during the current turn. */
  overrides: Record<string, RuntimeProviderConfig>;
  /** The session's own model, the delegate inherits it when nothing is pinned. */
  sessionProvider: RuntimeProviderConfig;
};

/** Provider a delegate runs on: the definition's pin, or the session's own. */
export function subagentProviderFor(
  definition: SubagentDefinition,
  models: DelegationModels,
): RuntimeProviderConfig | undefined {
  if (!definition.model) return models.sessionProvider;
  return models.pinned[subagentModelKey(definition.model)];
}

function comparableProvider(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * An explicit override that names the session's own provider/model is
 * semantically the same as omitting `Task.model`. Models sometimes echo the
 * current model id even when the delegation catalog is empty; accepting this
 * exact inheritance case avoids turning that harmless echo into a false
 * "model is not available" tool error while keeping other overrides gated.
 */
export function isSessionModelOverride(
  provider: RuntimeProviderConfig,
  key: string,
): boolean {
  const slash = key.indexOf("/");
  if (slash < 1) return false;
  const requestedProvider = comparableProvider(key.slice(0, slash));
  const requestedModel = key.slice(slash + 1).trim().toLowerCase();
  if (!requestedProvider || requestedModel !== provider.modelId.toLowerCase()) {
    return false;
  }
  return [provider.id, provider.vendorKey, provider.name]
    .filter((value): value is string => Boolean(value))
    .some((value) => comparableProvider(value) === requestedProvider);
}

/**
 * Repeating the target definition's own pin is omit, not an override. The
 * Task catalog prints that key, and models copy it back into `model`.
 */
export function isDefinitionPinOverride(
  definition: SubagentDefinition,
  key: string,
): boolean {
  if (!definition.model) return false;
  if (key === subagentModelKey(definition.model)) return true;
  const slash = key.indexOf("/");
  if (slash < 1) return false;
  const requestedProvider = comparableProvider(key.slice(0, slash));
  const requestedModel = key.slice(slash + 1).trim().toLowerCase();
  return (
    Boolean(requestedProvider) &&
    requestedProvider === comparableProvider(definition.model.providerId) &&
    requestedModel === definition.model.modelId.toLowerCase()
  );
}

/**
 * Keys explicitly enabled for Task.model at launch or authorized by main
 * on demand. A binding resolved only for a definition pin is not an opt-in.
 */
export function availableSubagentModelKeys(models: DelegationModels): string[] {
  const keys = new Set<string>();
  for (const key of models.enabledKeys) {
    if (models.pinned[key] || models.overrides[key]) keys.add(key);
  }
  for (const key of Object.keys(models.overrides)) keys.add(key);
  return [...keys];
}

/**
 * Build a markdown summary of models available for delegation, so the parent
 * agent can make informed model choices for Task.model overrides.
 */
export function subagentModelSummary(models: DelegationModels): string | undefined {
  const keys = availableSubagentModelKeys(models);
  if (keys.length === 0) {
    return [
      "No delegation model overrides are configured.",
      DELEGATION_DEFAULT_MODEL_GUIDANCE,
      DELEGATION_MODEL_OPT_IN_GUIDANCE,
    ].join(" ");
  }
  const lines: string[] = [
    "Available models for delegation (pass as `model` parameter on Task):\n",
  ];
  for (const key of keys) {
    const provider = models.pinned[key] ?? models.overrides[key];
    if (!provider) continue;
    const reasoning = provider.supportsReasoning ? "reasoning" : "standard";
    const levels = provider.supportedThinkingLevels?.length
      ? provider.supportedThinkingLevels.join("/")
      : "none";
    lines.push(
      `- \`${key}\` — ${provider.name}, ${reasoning}, thinking: ${levels}`,
    );
  }
  lines.push(
    "",
    "Pick cheaper/faster models for simple searches and read-only reviews. Reserve expensive reasoning models for complex multi-step analysis.",
  );
  return lines.join("\n");
}

/** The catalog key a resolved provider came from, if it came from one. */
export function delegationModelKeyFor(
  provider: RuntimeProviderConfig,
  models: DelegationModels,
): string | undefined {
  for (const [key, candidate] of Object.entries(models.pinned)) {
    if (candidate === provider) return key;
  }
  for (const [key, candidate] of Object.entries(models.overrides)) {
    if (candidate === provider) return key;
  }
  return undefined;
}
