/**
 * TypeSafe Jev structured classifier plugin (`typesafe.jev-classifier`).
 *
 * Replaces core Jev wiring with a self-contained plugin backed solely by
 * `@pi-desktop/plugin-sdk` (`pi.agent.registerTool`, `pi.net.fetch`,
 * `pi.plugin.getSettings/setSettings`, `pi.ui.openPanel`).
 */

const TYPESAFE_SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";
const TYPESAFE_JEV_MODEL_ID = "jev-latest";
const TOOL_NAME = "JevClassify";
const COMMAND_ID = "jev.configure";

const MAX_CONTEXT_BYTES = 24 * 1024;
const MAX_QUESTIONS = 16;
const MAX_CRITERIA = 32;
const MAX_TEXT_LENGTH = 1200;
const REQUEST_TIMEOUT_MS = 20_000;

let registered = false;

const JEV_TOOL_SCHEMA = {
  type: "object",
  properties: {
    context: {
      type: "object",
      additionalProperties: true,
      description:
        "Bounded JSON object containing only the sanitized state needed for the classification question(s). Must not exceed 24 KiB.",
    },
    questions: {
      type: "array",
      minItems: 1,
      maxItems: MAX_QUESTIONS,
      description: "1 to 16 structured choice, score, or bool questions to classify.",
      items: {
        oneOf: [
          {
            type: "object",
            properties: {
              type: { type: "string", const: "choice" },
              criteria: {
                type: "string",
                minLength: 1,
                maxLength: MAX_TEXT_LENGTH,
                description: "Decision rule the classifier uses to choose an option.",
              },
              options: {
                type: "array",
                minItems: 1,
                maxItems: MAX_CRITERIA,
                items: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH },
              },
              reason: { type: "boolean", description: "Request a short reason alongside the answer." },
            },
            required: ["type", "criteria", "options"],
          },
          {
            type: "object",
            properties: {
              type: { type: "string", const: "score" },
              criteria: {
                type: "array",
                minItems: 1,
                maxItems: MAX_CRITERIA,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH },
                    criteria: { type: "string", minLength: 1, maxLength: MAX_TEXT_LENGTH },
                    range: {
                      type: "array",
                      minItems: 2,
                      maxItems: 2,
                      items: { type: "number" },
                    },
                    weight: { type: "number" },
                  },
                  required: ["name", "criteria", "range", "weight"],
                },
              },
              reason: { type: "boolean", description: "Request a short reason alongside the score." },
            },
            required: ["type", "criteria"],
          },
          {
            type: "object",
            properties: {
              type: { type: "string", const: "bool" },
              criteria: {
                type: "string",
                minLength: 1,
                maxLength: MAX_TEXT_LENGTH,
                description: "Boolean proposition to evaluate as true or false.",
              },
              reason: { type: "boolean", description: "Request a short reason alongside the boolean." },
            },
            required: ["type", "criteria"],
          },
        ],
      },
    },
  },
  required: ["context", "questions"],
};

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyBoundedString(value, maxLength = MAX_TEXT_LENGTH) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function normalizeQuestion(raw) {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;
  if (raw.reason !== undefined && typeof raw.reason !== "boolean") return null;
  const reason = raw.reason === true ? { reason: true } : {};

  switch (raw.type) {
    case "choice": {
      if (!isNonEmptyBoundedString(raw.criteria) || !Array.isArray(raw.options)) {
        return null;
      }
      if (raw.options.length < 1 || raw.options.length > MAX_CRITERIA) {
        return null;
      }
      const options = [];
      for (const option of raw.options) {
        if (!isNonEmptyBoundedString(option)) return null;
        options.push(option);
      }
      return { type: "choice", criteria: raw.criteria, options, ...reason };
    }
    case "score": {
      if (!Array.isArray(raw.criteria) || raw.criteria.length < 1 || raw.criteria.length > MAX_CRITERIA) {
        return null;
      }
      const criteria = [];
      for (const item of raw.criteria) {
        if (!isRecord(item)) return null;
        if (!isNonEmptyBoundedString(item.name) || !isNonEmptyBoundedString(item.criteria)) {
          return null;
        }
        if (!Array.isArray(item.range) || item.range.length !== 2) return null;
        const [min, max] = item.range;
        if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return null;
        if (!Number.isFinite(item.weight) || item.weight <= 0) return null;
        criteria.push({
          name: item.name,
          criteria: item.criteria,
          range: [min, max],
          weight: item.weight,
        });
      }
      return { type: "score", criteria, ...reason };
    }
    case "bool": {
      if (!isNonEmptyBoundedString(raw.criteria)) return null;
      return { type: "bool", criteria: raw.criteria, ...reason };
    }
    default:
      return null;
  }
}

function normalizeInput(params) {
  if (!isRecord(params)) return null;
  if (!isRecord(params.context) || !Array.isArray(params.questions)) return null;
  if (params.questions.length < 1 || params.questions.length > MAX_QUESTIONS) return null;

  const questions = [];
  for (const question of params.questions) {
    const normalized = normalizeQuestion(question);
    if (!normalized) return null;
    questions.push(normalized);
  }

  let totalBytes = 0;
  try {
    totalBytes = Buffer.byteLength(
      JSON.stringify({ context: params.context, questions }),
      "utf8",
    );
  } catch {
    return null;
  }
  if (totalBytes > MAX_CONTEXT_BYTES) return null;

  return {
    context: params.context,
    questions,
  };
}

function redactSecret(text, apiKey) {
  let result = String(text || "");
  if (apiKey) {
    result = result.split(apiKey).join("[redacted]");
  }
  return result.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]").trim();
}

function extractErrorMessage(bodyText, fallbackStatus, apiKey) {
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      const raw =
        (isRecord(parsed?.error) && typeof parsed.error.message === "string" && parsed.error.message) ||
        (typeof parsed?.message === "string" && parsed.message) ||
        (typeof parsed?.error === "string" && parsed.error);
      if (raw) return redactSecret(raw, apiKey);
    } catch {
      const redacted = redactSecret(bodyText, apiKey);
      if (redacted) return redacted.slice(0, 300);
    }
  }
  return `HTTP ${fallbackStatus}`;
}

function taggedError(message, code) {
  return Object.assign(new Error(message), { code });
}

async function getConfig() {
  const raw = await pi.plugin.getSettings();
  const enabled = raw?.enabled !== false;
  const apiKey = typeof raw?.apiKey === "string" ? raw.apiKey.trim() : "";
  return { enabled, apiKey };
}

async function syncToolRegistration() {
  const { enabled, apiKey } = await getConfig();
  const shouldExpose = enabled && apiKey.length > 0;
  if (shouldExpose && !registered) {
    await pi.agent.registerTool({
      name: TOOL_NAME,
      description:
        "Classify JSON state with TypeSafe Jev and return structured choice, score, or boolean answers. The state and questions are sent directly to TypeSafe; include only information the user has approved for that service.",
      risk: "low",
      schema: JEV_TOOL_SCHEMA,
      execute: executeJevClassify,
    });
    registered = true;
  } else if (!shouldExpose && registered) {
    await pi.agent.unregisterTool(TOOL_NAME);
    registered = false;
  }
  return { enabled, configured: apiKey.length > 0, active: registered };
}

async function executeJevClassify(args, ctx) {
  const { enabled, apiKey } = await getConfig();
  if (!enabled || !apiKey) {
    throw taggedError(
      "Jev Classifier is disabled or missing a TypeSafe API key.",
      "JEV_INVALID_ARGUMENT",
    );
  }
  if (ctx?.signal?.aborted) {
    throw taggedError("Jev classification was aborted.", "JEV_ABORTED");
  }

  const normalized = normalizeInput(args);
  if (!normalized) {
    throw taggedError(
      "JevClassify requires a JSON object context and 1-16 valid structured questions; the total input must be at most 24 KiB.",
      "JEV_INVALID_ARGUMENT",
    );
  }

  let response;
  try {
    response = await pi.net.fetch({
      url: TYPESAFE_SYSTEM_ONE_URL,
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: TYPESAFE_JEV_MODEL_ID,
        context: normalized.context,
        questions: normalized.questions,
      }),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    if (ctx?.signal?.aborted) {
      throw taggedError("Jev classification was aborted.", "JEV_ABORTED");
    }
    const detail = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
    throw taggedError(`Jev classification failed: ${detail}`, "JEV_REQUEST_FAILED");
  }

  if (response.status < 200 || response.status >= 300) {
    const detail = extractErrorMessage(response.bodyText, response.status, apiKey);
    throw taggedError(`Jev classification failed (${response.status}): ${detail}`, "JEV_REQUEST_FAILED");
  }

  let parsed;
  try {
    parsed = JSON.parse(response.bodyText);
  } catch {
    throw taggedError("Jev returned an unreadable JSON response.", "JEV_REQUEST_FAILED");
  }

  const answers = Array.isArray(parsed?.answers) ? parsed.answers : [];
  return {
    answers,
    model: typeof parsed?.model === "string" ? parsed.model : TYPESAFE_JEV_MODEL_ID,
    ...(isRecord(parsed?.usage) ? { usage: parsed.usage } : {}),
  };
}

async function probeKey(apiKey) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) {
    return { ok: false, message: "TypeSafe API key is required." };
  }
  try {
    const response = await pi.net.fetch({
      url: TYPESAFE_SYSTEM_ONE_URL,
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: TYPESAFE_JEV_MODEL_ID,
        context: { probe: true },
        questions: [{ type: "noul" }],
      }),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    if (response.status >= 200 && response.status < 300) {
      return { ok: true };
    }
    return {
      ok: false,
      status: response.status,
      message: extractErrorMessage(response.bodyText, response.status, key),
    };
  } catch (error) {
    return {
      ok: false,
      message: redactSecret(error instanceof Error ? error.message : String(error), key),
    };
  }
}

module.exports = {
  async onLoad() {
    await pi.commands.register({
      id: COMMAND_ID,
      title: "Jev Classifier: Configure",
      keywords: ["jev", "typesafe", "classifier"],
      run: () => pi.ui.openPanel(),
    });
    await syncToolRegistration();
  },

  async onUnload() {
    await pi.commands.unregister(COMMAND_ID);
    if (registered) {
      await pi.agent.unregisterTool(TOOL_NAME);
      registered = false;
    }
  },

  async onPanelInvoke(channel, payload) {
    switch (channel) {
      case "jev.status":
        return await syncToolRegistration();
      case "jev.setEnabled": {
        const enabled = Boolean(payload?.enabled);
        await pi.plugin.setSettings({ enabled });
        return await syncToolRegistration();
      }
      case "jev.testAndSave": {
        const key = typeof payload?.apiKey === "string" ? payload.apiKey.trim() : "";
        const check = await probeKey(key);
        if (!check.ok) return { ...check, ...(await syncToolRegistration()) };
        const enabled = payload?.enabled === undefined ? true : Boolean(payload.enabled);
        await pi.plugin.setSettings({ apiKey: key, enabled });
        return { ok: true, ...(await syncToolRegistration()) };
      }
      case "jev.clearKey":
        await pi.plugin.setSettings({ apiKey: "" });
        return await syncToolRegistration();
      default:
        throw taggedError(`Unknown panel channel: ${channel}`, "UNKNOWN_CHANNEL");
    }
  },
};
