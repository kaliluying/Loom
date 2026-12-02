const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MAX_MODELS_PER_PROVIDER = 64;
const MAX_NAME_LENGTH = 80;

const ADAPTER_API_STYLES = [
  ["@ai-sdk/google-vertex/anthropic", "anthropic_messages"],
  ["@ai-sdk/anthropic", "anthropic_messages"],
  ["@ai-sdk/google-vertex", "google_generative_ai"],
  ["@ai-sdk/google", "google_generative_ai"],
  ["@ai-sdk/openai", "responses"],
];

const API_STYLE_ALIASES = {
  chat: "chat_completions",
  chat_completions: "chat_completions",
  "chat-completions": "chat_completions",
  completions: "chat_completions",
  "openai-chat": "chat_completions",
  "openai-completions": "chat_completions",
  responses: "responses",
  "openai-responses": "responses",
  "openai-codex-responses": "openai_codex_responses",
  openai_codex_responses: "openai_codex_responses",
  anthropic: "anthropic_messages",
  anthropic_messages: "anthropic_messages",
  "anthropic-messages": "anthropic_messages",
  messages: "anthropic_messages",
  google: "google_generative_ai",
  google_generative_ai: "google_generative_ai",
  "google-generative-ai": "google_generative_ai",
  gemini: "google_generative_ai",
  opencode_go: "opencode_go",
  "opencode-go": "opencode_go",
};

const NAMED_PRESETS = [
  { id: "openai", vendorKey: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiStyle: "responses" },
  { id: "anthropic", vendorKey: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com", apiStyle: "anthropic_messages" },
  { id: "google", vendorKey: "google", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiStyle: "google_generative_ai", aliases: ["gemini"] },
  { id: "openrouter", vendorKey: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiStyle: "chat_completions" },
  { id: "groq", vendorKey: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", apiStyle: "chat_completions" },
  { id: "xai", vendorKey: "xai", name: "xAI", baseUrl: "https://api.x.ai/v1", apiStyle: "chat_completions" },
  { id: "mistral", vendorKey: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1", apiStyle: "chat_completions" },
  { id: "togetherai", vendorKey: "togetherai", name: "Together AI", baseUrl: "https://api.together.xyz/v1", apiStyle: "chat_completions", aliases: ["together"] },
  { id: "fireworks-ai", vendorKey: "fireworks-ai", name: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", apiStyle: "chat_completions", aliases: ["fireworks"] },
  { id: "opencode_go", vendorKey: "opencode-go", name: "OpenCode Go", baseUrl: "https://opencode.ai/zen/go/v1", apiStyle: "opencode_go" },
  { id: "zai", vendorKey: "zai", name: "Z.AI", baseUrl: "https://api.z.ai/api/paas/v4", apiStyle: "chat_completions" },
  { id: "zai-coding-plan", vendorKey: "zai-coding-plan", name: "Z.AI Coding Plan", baseUrl: "https://api.z.ai/api/coding/paas/v4", apiStyle: "chat_completions" },
  { id: "deepseek", vendorKey: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", apiStyle: "chat_completions" },
  { id: "alibaba-cn", vendorKey: "alibaba-cn", name: "Alibaba (China)", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiStyle: "chat_completions", aliases: ["dashscope", "qwen"] },
  { id: "moonshotai-cn", vendorKey: "moonshotai-cn", name: "Moonshot AI (China)", baseUrl: "https://api.moonshot.cn/v1", apiStyle: "chat_completions", aliases: ["moonshot"] },
  { id: "zhipuai", vendorKey: "zhipuai", name: "Zhipu AI", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiStyle: "chat_completions", aliases: ["zhipu", "bigmodel"] },
  { id: "zhipuai-coding-plan", vendorKey: "zhipuai-coding-plan", name: "Zhipu AI Coding Plan", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", apiStyle: "chat_completions", aliases: ["zai-coding-cn"] },
  { id: "siliconflow-cn", vendorKey: "siliconflow-cn", name: "SiliconFlow (China)", baseUrl: "https://api.siliconflow.cn/v1", apiStyle: "chat_completions" },
  { id: "volcengine", vendorKey: "volcengine", name: "Volcengine Ark", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiStyle: "chat_completions", aliases: ["doubao", "ark"] },
  { id: "minimax-cn", vendorKey: "minimax-cn", name: "MiniMax", baseUrl: "https://api.minimaxi.com/anthropic/v1", apiStyle: "anthropic_messages", aliases: ["minimax"] },
  { id: "minimax-cn-openai", vendorKey: "minimax-cn", name: "MiniMax (OpenAI)", baseUrl: "https://api.minimaxi.com/v1", apiStyle: "chat_completions", aliases: ["minimax-openai", "minimax-compatible"] },
  { id: "stepfun-plan", vendorKey: "stepfun-step-plan", name: "StepFun Plan", baseUrl: "https://api.stepfun.com/step_plan/v1", apiStyle: "anthropic_messages" },
  { id: "xiaomi", vendorKey: "xiaomi", name: "Xiaomi", baseUrl: "https://api.xiaomimimo.com/v1", apiStyle: "chat_completions", aliases: ["mimo", "xiaomimimo"] },
  { id: "kimi-for-coding", vendorKey: "kimi-for-coding", name: "Kimi For Coding", baseUrl: "https://api.kimi.com/coding/v1", apiStyle: "anthropic_messages", aliases: ["kimi-coding", "kimi"] },
  { id: "ant-ling", vendorKey: "ant-ling", name: "Ant Ling", baseUrl: "https://api.ant-ling.com/v1", apiStyle: "chat_completions" },
  { id: "baseten", vendorKey: "baseten", name: "Baseten", baseUrl: "https://inference.baseten.co/v1", apiStyle: "chat_completions" },
  { id: "cerebras", vendorKey: "cerebras", name: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", apiStyle: "chat_completions" },
  { id: "huggingface", vendorKey: "huggingface", name: "Hugging Face", baseUrl: "https://router.huggingface.co/v1", apiStyle: "chat_completions", aliases: ["hugging-face", "hf"] },
  { id: "meta", vendorKey: "meta", name: "Meta", baseUrl: "https://api.meta.ai/v1", apiStyle: "responses" },
  { id: "minimax", vendorKey: "minimax", name: "MiniMax (International)", baseUrl: "https://api.minimax.io/anthropic/v1", apiStyle: "anthropic_messages" },
  { id: "moonshotai", vendorKey: "moonshotai", name: "Moonshot AI (International)", baseUrl: "https://api.moonshot.ai/v1", apiStyle: "chat_completions" },
  { id: "nvidia", vendorKey: "nvidia", name: "NVIDIA", baseUrl: "https://integrate.api.nvidia.com/v1", apiStyle: "chat_completions", aliases: ["nim"] },
  { id: "opencode", vendorKey: "opencode", name: "OpenCode Zen", baseUrl: "https://opencode.ai/zen/v1", apiStyle: "chat_completions", aliases: ["opencode-zen"] },
  { id: "vercel", vendorKey: "vercel", name: "Vercel AI Gateway", baseUrl: "https://ai-gateway.vercel.sh/v1", apiStyle: "chat_completions", aliases: ["vercel-ai-gateway"] },
];

const CC_SWITCH_APP_TYPES = [
  "claude",
  "claude-desktop",
  "codex",
  "gemini",
  "grokbuild",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
];

const PI_API_KEY_AUTH_TYPES = new Set(["api", "apikey", "api_key"]);

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function normalizeEndpointUrl(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

function normalizedVendorKey(value) {
  return (value ?? "").trim().toLowerCase().replace(/_/g, "-");
}

function matchNamedPreset({ vendorKey, baseUrl, apiStyle }) {
  const url = normalizeEndpointUrl(baseUrl);
  if (url) {
    const byUrl = NAMED_PRESETS.find((preset) => normalizeEndpointUrl(preset.baseUrl) === url);
    if (byUrl) return byUrl;
  }
  if (apiStyle === "opencode_go") {
    return NAMED_PRESETS.find((preset) => preset.id === "opencode_go");
  }
  const key = normalizedVendorKey(vendorKey);
  if (!key || key === "custom") return undefined;
  return NAMED_PRESETS.find(
    (preset) => preset.vendorKey === key || preset.aliases?.includes(key) || preset.id === key,
  );
}

function apiStyleForAdapter(npm) {
  const adapter = (npm ?? "").trim().toLowerCase();
  if (!adapter) return "chat_completions";
  for (const [name, style] of ADAPTER_API_STYLES) {
    if (adapter === name) return style;
  }
  return "chat_completions";
}

function resolveApiStyle(raw) {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return API_STYLE_ALIASES[key] ?? API_STYLE_ALIASES[key.replace(/_/g, "-")];
}

function isPlaceholderSecret(value) {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(trimmed)) return true;
  if (/your[_-]?api[_-]?key/i.test(trimmed)) return true;
  if (/^changeme$/i.test(trimmed)) return true;
  if (/^x+$/i.test(trimmed)) return true;
  return false;
}

function sanitizeSecret(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || isPlaceholderSecret(trimmed)) return undefined;
  return trimmed;
}

function resolveSecret(raw, env = {}) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("env:")) {
    const name = trimmed.slice(4).trim();
    return name ? sanitizeSecret(env[name]) : undefined;
  }
  const braced = trimmed.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (braced) return sanitizeSecret(env[braced[1]]);
  return sanitizeSecret(trimmed);
}

function firstSecret(...values) {
  for (const value of values) {
    const secret = sanitizeSecret(value);
    if (secret) return secret;
  }
  return undefined;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function stringMap(value) {
  const record = asRecord(value);
  if (!record) return {};
  const out = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === "string" && raw.trim()) out[key] = raw;
  }
  return out;
}

function uniqueModelIds(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const id = value?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function bindingForCustomModel(id) {
  return {
    id: id.trim(),
    contextWindow: 128000,
    contextWindowSource: "catalog",
    maxTokens: 16384,
    maxTokensSource: "catalog",
    thinkingLevels: [],
    defaultThinkingLevel: null,
    supportsImages: null,
    supportsDocuments: null,
  };
}

function positiveInt(value) {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n);
}

function bindingFromGenericModel(id, record) {
  const modelId = firstString(id, record?.id);
  if (!modelId) return null;
  const base = bindingForCustomModel(modelId);
  const limit = asRecord(record?.limit);
  const contextWindow = positiveInt(record?.contextWindow ?? record?.context_window ?? limit?.context);
  const maxTokens = positiveInt(
    record?.maxTokens ?? record?.max_tokens ?? record?.maxOutputTokens ?? limit?.output,
  );
  return {
    ...base,
    contextWindow: contextWindow ?? base.contextWindow,
    contextWindowSource:
      record?.contextWindowSource === "catalog" || record?.contextWindowSource === "user"
        ? record.contextWindowSource
        : contextWindow === undefined
          ? base.contextWindowSource
          : "user",
    maxTokens: maxTokens ?? base.maxTokens,
    maxTokensSource:
      record?.maxTokensSource === "catalog" || record?.maxTokensSource === "user"
        ? record.maxTokensSource
        : maxTokens === undefined
          ? base.maxTokensSource
          : "user",
  };
}

function bindingFromPiModel(value) {
  if (typeof value === "string") return bindingForCustomModel(value);
  const record = asRecord(value);
  const id = firstString(record?.id);
  if (!id) return null;
  const binding = bindingFromGenericModel(id, record);
  if (!binding) return null;
  const input = Array.isArray(record?.input) ? record.input : [];
  const supportsImages = input.includes("image") ? true : binding.supportsImages;
  if (record?.reasoning === true) {
    return {
      ...binding,
      thinkingLevels: ["off", "low", "medium", "high"],
      defaultThinkingLevel: "medium",
      supportsImages,
    };
  }
  return supportsImages === binding.supportsImages ? binding : { ...binding, supportsImages };
}

function dedupeBindings(models) {
  const seen = new Set();
  const out = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...model, id });
  }
  return out;
}

function clipName(name) {
  const trimmed = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!trimmed) return "Imported provider";
  return trimmed.length > MAX_NAME_LENGTH ? `${trimmed.slice(0, MAX_NAME_LENGTH - 1)}...` : trimmed;
}

function finishDraft(seed) {
  const modelIds = uniqueModelIds(seed.modelIds).slice(0, MAX_MODELS_PER_PROVIDER);
  if (modelIds.length === 0) return null;
  const trimmedUrl = seed.baseUrl?.trim() || null;
  const preset = matchNamedPreset({
    vendorKey: seed.vendorHint,
    baseUrl: trimmedUrl ?? undefined,
    apiStyle: seed.apiStyle,
  });
  const vendorKey =
    trimmedUrl && !preset
      ? "custom"
      : preset?.vendorKey ??
        (seed.vendorHint && seed.vendorHint !== "custom" ? seed.vendorHint : "custom");
  const models =
    seed.models && seed.models.length > 0
      ? dedupeBindings(seed.models).slice(0, MAX_MODELS_PER_PROVIDER)
      : modelIds.map((id) => bindingForCustomModel(id));
  if (models.length === 0) return null;
  const secret = sanitizeSecret(seed.secretValue);
  return {
    source: seed.source,
    externalId: seed.externalId.trim() || "default",
    name: clipName(seed.name || preset?.name || seed.externalId),
    baseUrl: trimmedUrl,
    apiStyle: seed.apiStyle,
    modelIds: models.map((model) => model.id),
    hasSecret: Boolean(secret),
    vendorKey,
    models,
    secretValue: secret,
    supportsReasoning: seed.supportsReasoning,
  };
}

function publicModelConfigCandidate(draft) {
  return {
    source: draft.source,
    externalId: draft.externalId,
    name: draft.name,
    baseUrl: draft.baseUrl,
    apiStyle: draft.apiStyle,
    modelIds: draft.modelIds,
    hasSecret: draft.hasSecret,
  };
}

function existingProviderMatchKey(input) {
  const url = normalizeEndpointUrl(input.baseUrl ?? undefined);
  const style = (input.apiStyle ?? "").trim().toLowerCase();
  if (url) return `url:${url}|${style}`;
  return `vendor:${(input.vendorKey ?? "custom").trim().toLowerCase()}|${style}`;
}

function draftMatchesExisting(draft, existing) {
  const key = existingProviderMatchKey(draft);
  return existing.some((row) => {
    if (existingProviderMatchKey(row) !== key) return false;
    const leftSecret = sanitizeSecret(draft.secretValue);
    const rightSecret = sanitizeSecret(row.secretValue);
    if (leftSecret || rightSecret) return leftSecret === rightSecret;
    return draft.hasSecret !== true && row.hasSecret !== true;
  });
}

function stripJsonc(text) {
  let out = "";
  let i = 0;
  let inString = false;
  let quote = "";
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) inString = false;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripTrailingCommas(text) {
  let out = "";
  let i = 0;
  let inString = false;
  let quote = "";
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) inString = false;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === "}" || text[j] === "]") {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseJsonDocument(text) {
  try {
    return JSON.parse(text);
  } catch {
    // fall through to JSONC
  }
  try {
    return JSON.parse(stripTrailingCommas(stripJsonc(text)));
  } catch {
    return null;
  }
}

function modelIdFromUnknown(value) {
  if (typeof value === "string") return value.trim() || undefined;
  const record = asRecord(value);
  return firstString(record?.id, record?.model, record?.modelID, record?.modelId);
}

function modelIdsFromUnknown(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(modelIdFromUnknown).filter(Boolean);
  const record = asRecord(value);
  if (!record) return [];
  return Object.keys(record).filter((key) => key.trim());
}

function modelBindingsFromUnknown(value, fallbackIds) {
  const record = asRecord(value);
  if (record) {
    const bindings = [];
    for (const [id, raw] of Object.entries(record)) {
      const binding = bindingFromGenericModel(id, asRecord(raw));
      if (binding) bindings.push(binding);
    }
    if (bindings.length > 0) return bindings;
  }
  if (Array.isArray(value)) {
    const bindings = value
      .map((entry) => bindingFromGenericModel(modelIdFromUnknown(entry) ?? "", asRecord(entry)))
      .filter(Boolean);
    if (bindings.length > 0) return bindings;
  }
  return fallbackIds.map((id) => bindingForCustomModel(id));
}

function defaultModelForProvider(providerId, model) {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return model;
  return model.slice(0, slash) === providerId ? model.slice(slash + 1) : undefined;
}

function authApiKey(value) {
  const record = asRecord(value);
  if (!record) return undefined;
  const kind = firstString(record.type, record.kind)?.toLowerCase();
  if (kind && !PI_API_KEY_AUTH_TYPES.has(kind)) return undefined;
  return firstString(record.key, record.apiKey, record.token);
}

function isShellCommandSecret(raw) {
  return typeof raw === "string" && raw.trim().startsWith("!");
}

function authHeaderValue(headers) {
  const record = asRecord(headers);
  return firstString(
    record?.Authorization,
    record?.authorization,
    record?.["x-api-key"],
    record?.["X-Api-Key"],
  );
}

function secretFromAuthHeader(headers) {
  const value = authHeaderValue(headers);
  if (!value) return undefined;
  const bearer = value.match(/^Bearer\s+(.+)$/i);
  return sanitizeSecret(bearer ? bearer[1] : value);
}

function looksLikeProviderMap(root) {
  return Object.values(root).some((value) => {
    const record = asRecord(value);
    return Boolean(record && (record.baseUrl || record.baseURL || record.models || record.api));
  });
}

function splitCsv(value) {
  if (!value) return [];
  return value.split(/[,\s]+/).map((part) => part.trim()).filter(Boolean);
}

function stringValue(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function stripTomlComment(line) {
  let inString = false;
  let quote = "";
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseQuoted(input, quote) {
  if (!input.startsWith(quote)) return null;
  if (quote === "'") {
    const end = input.indexOf("'", 1);
    if (end < 0) return null;
    return { value: input.slice(1, end), rest: input.slice(end + 1) };
  }
  let out = "";
  for (let i = 1; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "\\") {
      const next = input[i + 1];
      if (next === undefined) return null;
      const map = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
      out += map[next] ?? next;
      i += 1;
      continue;
    }
    if (ch === '"') return { value: out, rest: input.slice(i + 1) };
    out += ch;
  }
  return null;
}

function parseTomlTableHeader(line) {
  if (!line.startsWith("[") || !line.endsWith("]")) return null;
  let rest = line.slice(1, -1).trim();
  const parts = [];
  while (rest.length > 0) {
    rest = rest.trimStart();
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quoted = parseQuoted(rest, rest[0]);
      if (!quoted) return null;
      parts.push(quoted.value);
      rest = quoted.rest.trimStart();
      if (rest.startsWith(".")) rest = rest.slice(1);
      continue;
    }
    const match = rest.match(/^([A-Za-z0-9_-]+)/);
    if (!match) return null;
    parts.push(match[1]);
    rest = rest.slice(match[1].length).trimStart();
    if (rest.startsWith(".")) rest = rest.slice(1);
  }
  return parts.join(".");
}

function isValueBoundary(ch) {
  return !ch || /[\s#,}\]]/.test(ch);
}

function parseTomlValue(raw) {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    return parseQuoted(trimmed, trimmed[0]);
  }
  if (trimmed.startsWith("true") && isValueBoundary(trimmed[4])) {
    return { value: true, rest: trimmed.slice(4) };
  }
  if (trimmed.startsWith("false") && isValueBoundary(trimmed[5])) {
    return { value: false, rest: trimmed.slice(5) };
  }
  const num = trimmed.match(/^-?\d+(?:\.\d+)?/);
  if (num && isValueBoundary(trimmed[num[0].length])) {
    return { value: Number(num[0]), rest: trimmed.slice(num[0].length) };
  }
  return null;
}

function parseTomlSubset(text) {
  const root = {};
  const tables = new Map();
  let current = root;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line || line.startsWith("[[")) continue;
    if (line.startsWith("[")) {
      const header = parseTomlTableHeader(line);
      if (!header) continue;
      const existing = tables.get(header) ?? {};
      tables.set(header, existing);
      current = existing;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, "");
    const parsed = parseTomlValue(line.slice(eq + 1));
    if (!key || !parsed) continue;
    current[key] = parsed.value;
  }
  return { root, tables };
}

function parseClaudeCodeModelConfig(settings, localSettings) {
  const global = asRecord(settings) ?? {};
  const local = asRecord(localSettings) ?? {};
  const env = { ...stringMap(global.env), ...stringMap(local.env) };
  const baseUrl = firstString(env.ANTHROPIC_BASE_URL, env.ANTHROPIC_API_URL);
  const secret = firstSecret(env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN);
  const modelIds = uniqueModelIds([
    firstString(local.model, global.model),
    env.ANTHROPIC_DEFAULT_SONNET_MODEL,
    env.ANTHROPIC_DEFAULT_OPUS_MODEL,
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    env.ANTHROPIC_MODEL,
  ]);
  if (modelIds.length === 0 || (!baseUrl && !secret)) return [];
  const draft = finishDraft({
    source: "claude-code",
    externalId: "default",
    name: "Claude Code",
    baseUrl,
    apiStyle: "anthropic_messages",
    vendorHint: baseUrl ? "custom" : "anthropic",
    modelIds,
    secretValue: secret,
  });
  return draft ? [draft] : [];
}

function parseOpenCodeModelConfig(config, auth, env = {}) {
  const root = asRecord(config) ?? {};
  const providers = asRecord(root.provider) ?? asRecord(root.providers) ?? {};
  const authMap = asRecord(auth) ?? {};
  const defaultModel = firstString(root.model);
  const drafts = [];
  for (const [id, raw] of Object.entries(providers)) {
    const record = asRecord(raw);
    if (!record) continue;
    const options = asRecord(record.options) ?? {};
    const baseUrl = firstString(options.baseURL, options.baseUrl, record.baseURL, record.baseUrl);
    const npm = firstString(record.npm, record.adapter);
    const apiStyle =
      resolveApiStyle(firstString(record.api, options.api, record.apiStyle)) ??
      (npm ? apiStyleForAdapter(npm) : undefined);
    const ownModelIds = modelIdsFromUnknown(record.models);
    const modelIds = uniqueModelIds([
      ...ownModelIds,
      ...(ownModelIds.length === 0 ? [defaultModelForProvider(id, defaultModel)] : []),
    ]);
    if (modelIds.length === 0) continue;
    const secret = firstSecret(
      resolveSecret(options.apiKey ?? record.apiKey, env),
      authApiKey(authMap[id]),
      secretFromAuthHeader(options.headers ?? record.headers),
    );
    const draft = finishDraft({
      source: "opencode",
      externalId: id,
      name: firstString(record.name, record.label) || id,
      baseUrl,
      apiStyle: apiStyle ?? "chat_completions",
      vendorHint: id,
      modelIds,
      secretValue: secret,
      models: modelBindingsFromUnknown(record.models, modelIds),
    });
    if (draft) drafts.push(draft);
  }
  return drafts;
}

function parseCodexModelConfig(toml, env = {}) {
  const extracted = parseTomlSubset(toml);
  const drafts = [];
  const defaultModel = stringValue(extracted.root.model);
  for (const [tableKey, fields] of extracted.tables) {
    if (!tableKey.startsWith("model_providers.")) continue;
    const id = tableKey.slice("model_providers.".length);
    if (!id) continue;
    if (fields.requires_openai_auth === true && !stringValue(fields.env_key) && !stringValue(fields.api_key)) {
      continue;
    }
    const baseUrl = stringValue(fields.base_url) ?? stringValue(fields.baseUrl);
    const envKey = stringValue(fields.env_key) ?? stringValue(fields.envKey);
    const secret = firstSecret(
      resolveSecret(stringValue(fields.api_key) ?? stringValue(fields.apiKey), env),
      envKey ? env[envKey] : undefined,
    );
    const wire = stringValue(fields.wire_api) ?? stringValue(fields.wireApi);
    const modelIds = uniqueModelIds([defaultModel, ...splitCsv(stringValue(fields.models))]);
    if (modelIds.length === 0) continue;
    const draft = finishDraft({
      source: "codex",
      externalId: id,
      name: stringValue(fields.name) || id,
      baseUrl,
      apiStyle: resolveApiStyle(wire) ?? "chat_completions",
      vendorHint: id,
      modelIds,
      secretValue: secret,
    });
    if (draft) drafts.push(draft);
  }
  return drafts;
}

function parsePiModelConfig(modelsJson, env = {}) {
  const root = asRecord(modelsJson) ?? {};
  const providers = asRecord(root.providers) ?? (looksLikeProviderMap(root) ? root : {});
  const drafts = [];
  for (const [id, raw] of Object.entries(providers)) {
    if (id === "providers") continue;
    const record = asRecord(raw);
    if (!record) continue;
    const baseUrl = firstString(record.baseUrl, record.baseURL, record.url);
    const apiStyle = resolveApiStyle(firstString(record.api, record.apiStyle, record.type));
    const headers = asRecord(record.headers);
    const secret = firstSecret(
      isShellCommandSecret(record.apiKey ?? record.api_key)
        ? undefined
        : resolveSecret(record.apiKey ?? record.api_key, env),
      isShellCommandSecret(authHeaderValue(headers)) ? undefined : secretFromAuthHeader(headers),
    );
    const modelEntries = Array.isArray(record.models) ? record.models : [];
    const modelIds = uniqueModelIds(modelEntries.map(modelIdFromUnknown));
    if (modelIds.length === 0) continue;
    const reasoning = modelEntries.some((entry) => asRecord(entry)?.reasoning === true);
    const draft = finishDraft({
      source: "pi",
      externalId: id,
      name: firstString(record.name, record.label) || id,
      baseUrl,
      apiStyle: apiStyle ?? "chat_completions",
      vendorHint: id,
      modelIds,
      secretValue: secret,
      supportsReasoning: reasoning || undefined,
      models: modelEntries.map((entry) => bindingFromPiModel(entry)).filter(Boolean),
    });
    if (draft) drafts.push(draft);
  }
  return drafts;
}

function selectPiModelEntry(models) {
  const groups = new Map();
  for (const raw of models) {
    const record = asRecord(raw);
    const modelId = firstString(record?.id);
    const baseUrl = firstString(record?.baseUrl, record?.baseURL);
    const apiStyle = resolveApiStyle(firstString(record?.api, record?.apiStyle));
    if (!modelId || !baseUrl || !apiStyle) continue;
    const key = `${baseUrl}\n${apiStyle}`;
    const group = groups.get(key);
    if (group) group.models.push(raw);
    else groups.set(key, { baseUrl, apiStyle, models: [raw] });
  }
  let selected = null;
  for (const group of groups.values()) {
    if (!selected || group.models.length > selected.models.length) selected = group;
  }
  return selected;
}

function parsePiAuthModelConfig(authJson, modelsStoreJson, env = {}) {
  const auth = asRecord(authJson) ?? {};
  const store = asRecord(modelsStoreJson) ?? {};
  const apiKeys = {};
  const drafts = [];
  for (const [id, raw] of Object.entries(auth)) {
    const record = asRecord(raw);
    if (!record) continue;
    const kind = firstString(record.type, record.kind)?.toLowerCase();
    if (kind && !PI_API_KEY_AUTH_TYPES.has(kind)) continue;
    const rawKey = authApiKey(record);
    if (rawKey && !isShellCommandSecret(rawKey)) {
      const secret = resolveSecret(rawKey, env);
      if (secret) apiKeys[id] = secret;
    }
    const entry = asRecord(store[id]);
    const models = Array.isArray(entry?.models) ? entry.models : [];
    const selection = selectPiModelEntry(models);
    if (!selection) continue;
    const preset = matchNamedPreset({
      vendorKey: id,
      baseUrl: selection.baseUrl,
      apiStyle: selection.apiStyle,
    });
    const draft = finishDraft({
      source: "pi",
      externalId: id,
      name: preset?.name ?? id,
      baseUrl: selection.baseUrl,
      apiStyle: selection.apiStyle,
      vendorHint: id,
      modelIds: selection.models.map((m) => firstString(asRecord(m)?.id)).filter(Boolean),
      secretValue: apiKeys[id],
      supportsReasoning: selection.models.some((m) => asRecord(m)?.reasoning === true),
      models: selection.models.map((m) => bindingFromPiModel(m)).filter(Boolean),
    });
    if (draft) drafts.push(draft);
  }
  return { apiKeys, drafts };
}

function retagCcSwitch(row, drafts) {
  return drafts.map((draft) => ({
    ...draft,
    source: "cc-switch",
    externalId:
      drafts.length === 1
        ? `${row.appType}:${row.id}`
        : `${row.appType}:${row.id}:${draft.externalId}`,
    name: clipName(row.name || draft.name),
  }));
}

function parseCcSwitchConfigJson(document) {
  const root = asRecord(document);
  if (!root) return [];
  const rows = [];
  for (const appType of CC_SWITCH_APP_TYPES) {
    const app = asRecord(root[appType]);
    const providers = asRecord(app?.providers);
    if (!providers) continue;
    for (const [id, raw] of Object.entries(providers)) {
      const record = asRecord(raw);
      if (!record) continue;
      rows.push({
        id: firstString(record.id) || id,
        appType,
        name: firstString(record.name) || id,
        settingsConfig: record.settingsConfig ?? record.settings_config ?? record,
      });
    }
  }
  return rows;
}

function parseCcSwitchProvider(row, env) {
  const appType = row.appType.trim().toLowerCase();
  if (appType === "claude" || appType === "claude-desktop") {
    const parsed = parseClaudeCodeModelConfig(row.settingsConfig);
    if (parsed.length > 0) return retagCcSwitch(row, parsed);
    const settings = asRecord(row.settingsConfig);
    const envMap = stringMap(settings?.env);
    const secret = firstSecret(envMap.ANTHROPIC_API_KEY, envMap.ANTHROPIC_AUTH_TOKEN);
    const baseUrl = firstString(envMap.ANTHROPIC_BASE_URL, envMap.ANTHROPIC_API_URL);
    if (!baseUrl && !secret) return [];
    const draft = finishDraft({
      source: "cc-switch",
      externalId: `${row.appType}:${row.id}`,
      name: row.name || row.id,
      baseUrl,
      apiStyle: "anthropic_messages",
      vendorHint: baseUrl ? "custom" : "anthropic",
      modelIds: ["default"],
      secretValue: secret,
    });
    return draft ? [draft] : [];
  }
  if (appType === "opencode" || appType === "hermes") {
    return retagCcSwitch(
      row,
      parseOpenCodeModelConfig({ provider: { [row.id]: row.settingsConfig } }, undefined, env),
    );
  }
  if (appType === "pi") {
    return [];
  }
  if (appType === "codex" || appType === "grokbuild") {
    const settings = asRecord(row.settingsConfig) ?? {};
    const toml = typeof settings.config === "string" ? settings.config : "";
    const auth = asRecord(settings.auth) ?? {};
    const authSecret = firstSecret(firstString(auth.OPENAI_API_KEY, auth.api_key));
    const parsed = parseCodexModelConfig(toml, env);
    const withAuth = parsed.map((draft) => ({
      ...draft,
      secretValue: draft.secretValue ?? authSecret,
      hasSecret: Boolean(draft.secretValue ?? authSecret),
    }));
    if (withAuth.length > 0) return retagCcSwitch(row, withAuth);
    const baseUrl = toml.match(/base_url\s*=\s*"([^"]+)"/)?.[1];
    const model = toml.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
    if (!baseUrl && !authSecret) return [];
    const draft = finishDraft({
      source: "cc-switch",
      externalId: `${row.appType}:${row.id}`,
      name: row.name || row.id,
      baseUrl,
      apiStyle: appType === "codex" ? "responses" : "chat_completions",
      vendorHint: baseUrl ? "custom" : row.appType,
      modelIds: model ? [model] : ["default"],
      secretValue: authSecret,
    });
    return draft ? [draft] : [];
  }
  if (appType === "gemini") {
    const settings = asRecord(row.settingsConfig) ?? {};
    const envMap = stringMap(settings.env);
    const config = asRecord(settings.config) ?? {};
    const baseUrl = firstString(envMap.GOOGLE_GEMINI_BASE_URL, envMap.GEMINI_BASE_URL, envMap.GOOGLE_API_BASE);
    const secret = firstSecret(resolveSecret(envMap.GEMINI_API_KEY, env), resolveSecret(envMap.GOOGLE_API_KEY, env));
    const modelIds = uniqueModelIds([firstString(config.model, settings.model, envMap.GEMINI_MODEL, envMap.GOOGLE_MODEL)]);
    const named = matchNamedPreset({ baseUrl: baseUrl ?? undefined, vendorKey: "google" });
    if (!baseUrl && !secret) return [];
    const draft = finishDraft({
      source: "cc-switch",
      externalId: `${row.appType}:${row.id}`,
      name: row.name || row.id,
      baseUrl,
      apiStyle: named?.apiStyle ?? (baseUrl ? "chat_completions" : "google_generative_ai"),
      vendorHint: baseUrl && !named ? "custom" : "google",
      modelIds: modelIds.length > 0 ? modelIds : ["default"],
      secretValue: secret,
    });
    return draft ? [draft] : [];
  }
  return [];
}

function parseCcSwitchProviders(rows, env = {}) {
  const drafts = [];
  for (const row of rows) drafts.push(...parseCcSwitchProvider(row, env));
  return drafts;
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJson(filePath) {
  const text = await readText(filePath);
  if (text == null) return null;
  return parseJsonDocument(text);
}

async function readFirstJson(...filePaths) {
  for (const filePath of filePaths) {
    const value = await readJson(filePath);
    if (value != null) return value;
  }
  return null;
}

async function readCcSwitchSqlite(filePath) {
  try {
    await fs.access(filePath);
  } catch {
    return [];
  }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT id, app_type AS appType, name, settings_config AS settingsConfig FROM providers")
        .all();
      return rows.map((row) => ({
        id: String(row.id ?? ""),
        appType: String(row.appType ?? ""),
        name: String(row.name || row.id || ""),
        settingsConfig: parseJsonDocument(String(row.settingsConfig ?? "{}")),
      }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

async function scanModelConfigs(options = {}) {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  const [ccSwitch, claude, opencode, codex, pi] = await Promise.all([
    (async () => {
      const dir = path.join(home, ".cc-switch");
      const dbRows = await readCcSwitchSqlite(path.join(dir, "cc-switch.db"));
      if (dbRows.length > 0) return parseCcSwitchProviders(dbRows, env);
      const json = await readJson(path.join(dir, "config.json"));
      return parseCcSwitchProviders(parseCcSwitchConfigJson(json), env);
    })(),
    (async () => {
      const settings = await readJson(path.join(home, ".claude", "settings.json"));
      const local = await readJson(path.join(home, ".claude", "settings.local.json"));
      return parseClaudeCodeModelConfig(settings, local);
    })(),
    (async () => {
      const configDir = path.join(home, ".config", "opencode");
      const config =
        (await readJson(path.join(configDir, "opencode.json"))) ??
        (await readJson(path.join(configDir, "opencode.jsonc")));
      const auth =
        (await readJson(path.join(home, ".local", "share", "opencode", "auth.json"))) ??
        (await readJson(path.join(configDir, "auth.json")));
      return parseOpenCodeModelConfig(config, auth, env);
    })(),
    (async () => {
      const text = await readText(path.join(home, ".codex", "config.toml"));
      return text == null ? [] : parseCodexModelConfig(text, env);
    })(),
    (async () => {
      const agentDir = path.join(home, ".pi", "agent");
      const fallbackDir = path.join(home, ".pi");
      const [models, auth, modelsStore] = await Promise.all([
        readFirstJson(path.join(agentDir, "models.json"), path.join(fallbackDir, "models.json")),
        readFirstJson(path.join(agentDir, "auth.json"), path.join(fallbackDir, "auth.json")),
        readFirstJson(
          path.join(agentDir, "models-store.json"),
          path.join(fallbackDir, "models-store.json"),
        ),
      ]);
      const drafts = parsePiModelConfig(models, env);
      const authConfig = parsePiAuthModelConfig(auth, modelsStore, env);
      const byProvider = new Map(drafts.map((draft) => [draft.externalId, draft]));
      for (const draft of authConfig.drafts) {
        if (byProvider.has(draft.externalId)) continue;
        drafts.push(draft);
        byProvider.set(draft.externalId, draft);
      }
      return drafts.map((draft) => {
        if (draft.hasSecret) return draft;
        const secret = authConfig.apiKeys[draft.externalId];
        return secret ? { ...draft, secretValue: secret, hasSecret: true } : draft;
      });
    })(),
  ]);

  const extra = [...claude, ...opencode, ...codex, ...pi].filter(
    (draft) => !ccSwitch.some((candidate) => draftMatchesExisting(draft, [candidate])),
  );
  return [...ccSwitch, ...extra];
}

module.exports = {
  scanModelConfigs,
  publicModelConfigCandidate,
  parseClaudeCodeModelConfig,
  parseOpenCodeModelConfig,
  parseCodexModelConfig,
  parsePiModelConfig,
  parsePiAuthModelConfig,
  parseCcSwitchConfigJson,
  parseCcSwitchProviders,
  draftMatchesExisting,
};
