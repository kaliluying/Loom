import {
  API_STYLES,
  OPENCODE_GO_API_STYLE,
  matchNamedPreset,
  normalizeApiStyle,
  type CatalogApiStyle,
  type ProviderPublic,
} from "@loom/shared";

export function isAccountOnlyApiStyle(style?: string): boolean {
  return style === "openai_codex_responses" || style === "pi_messages";
}

export function apiStyleForForm(value?: string | null): {
  style: CatalogApiStyle;
  unsupported?: string;
} {
  try {
    return { style: normalizeApiStyle(value) };
  } catch {
    return { style: "chat_completions", unsupported: value ?? undefined };
  }
}

/** The transport vocabulary also contains account-only and named-service APIs. */
export const CUSTOM_PROVIDER_API_STYLES = API_STYLES.filter(
  (style) => !isAccountOnlyApiStyle(style) && style !== OPENCODE_GO_API_STYLE,
);

/** Localized names for every transport in the catalog. */
export const API_STYLE_LABEL_KEYS: Record<CatalogApiStyle, string> = {
  chat_completions: "settings.apiStyleChatCompletions",
  responses: "settings.apiStyleResponses",
  anthropic_messages: "settings.apiStyleAnthropic",
  google_generative_ai: "settings.apiStyleGoogle",
  openai_codex_responses: "settings.apiStyleCodexResponses",
  pi_messages: "settings.apiStylePiMessages",
  opencode_go: "settings.apiStyleOpenCodeGo",
};

export function needsCustomApiStyleChoice(
  style: CatalogApiStyle,
  savedStyle?: string,
): boolean {
  return isAccountOnlyApiStyle(style) && style !== savedStyle;
}

export function providerSetupPreset(provider?: ProviderPublic | null) {
  if (!provider || isAccountOnlyApiStyle(provider.apiStyle)) return undefined;
  const preset = matchNamedPreset({
    vendorKey: provider.vendorKey,
    baseUrl: provider.baseUrl,
    apiStyle: provider.apiStyle,
  });
  // A published hostname does not override an explicitly saved wire format.
  return provider.apiStyle && preset?.apiStyle !== provider.apiStyle ? undefined : preset;
}
