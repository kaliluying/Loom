import { TOOL_ACTIVATION_SECTION } from "./fixed-tool-declarations.js";
import { SKILL_SECTION_PREFIX } from "./plugin-skills-prompt.js";

/**
 * Cache-friendly stable prompt prefix ordering (ADR 0352).
 *
 * Cloud providers cache the longest matching prompt prefix across turns.
 * Placing deterministic system instructions, tool declarations, and static
 * workspace context strictly ahead of volatile turn-scoped metadata
 * (timestamps, context budget reminders, ephemeral counters) maximizes Prompt
 * Cache hit rates without dropping any runtime signal.
 */

export const PROMPT_CACHE_BOUNDARY_MARKER = "\n\n<!-- loom:volatile-context -->\n\n";

/** Well-known volatile section names placed strictly after the cacheable prefix. */
export const VOLATILE_SYSTEM_SECTIONS: ReadonlySet<string> = new Set([
  "context_budget",
]);

export interface PromptLayoutSections {
  /** Deterministic core system instructions. */
  stableInstructions: string;
  /** Optional tool activation summary belonging to the stable prefix. */
  toolActivation?: string;
  /** Optional static skill declarations belonging to the stable prefix. */
  skills?: string;
  /** Optional stable project/workspace context belonging to the prefix. */
  staticContext?: string;
  /** Volatile per-turn metadata placed after the cacheable boundary. */
  volatileMetadata?: readonly string[];
}

export interface PromptLayoutResult {
  stablePrefix: string;
  volatileSuffix: string;
  fullPrompt: string;
  boundaryOffset: number;
}

/**
 * Build a system prompt whose stable prefix stays byte-identical across turns
 * while volatile metadata is appended strictly after {@link PROMPT_CACHE_BOUNDARY_MARKER}.
 */
export function buildCacheFriendlySystemPrompt(
  sections: PromptLayoutSections,
): PromptLayoutResult {
  const stableParts = [
    sections.stableInstructions,
    sections.toolActivation,
    sections.skills,
    sections.staticContext,
  ]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter((part) => part.length > 0);

  const stablePrefix = stableParts.join("\n\n");
  const volatileParts = (sections.volatileMetadata ?? [])
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const volatileSuffix = volatileParts.join("\n\n");

  const fullPrompt = volatileSuffix
    ? `${stablePrefix}${PROMPT_CACHE_BOUNDARY_MARKER}${volatileSuffix}`
    : stablePrefix;

  return {
    stablePrefix,
    volatileSuffix,
    fullPrompt,
    boundaryOffset: stablePrefix.length,
  };
}

/**
 * Order system transcript section names so stable sections always precede
 * volatile sections (`context_budget`, etc.), keeping the serialized prefix
 * cache-friendly across turns.
 */
export function orderSystemSectionNames(names: readonly string[]): string[] {
  const unique = new Set(names);
  const stable: string[] = [];
  const volatile: string[] = [];

  const pushIfPresent = (name: string) => {
    if (unique.delete(name)) {
      stable.push(name);
    }
  };

  pushIfPresent("runtime");
  pushIfPresent(TOOL_ACTIVATION_SECTION);
  pushIfPresent("skills");

  const skillNames = [...unique]
    .filter((name) => name.startsWith(SKILL_SECTION_PREFIX))
    .sort((a, b) => a.localeCompare(b));
  for (const name of skillNames) {
    unique.delete(name);
    stable.push(name);
  }

  pushIfPresent("context");

  const remaining = [...unique].sort((a, b) => a.localeCompare(b));
  for (const name of remaining) {
    if (VOLATILE_SYSTEM_SECTIONS.has(name)) {
      volatile.push(name);
    } else {
      stable.push(name);
    }
  }

  return [...stable, ...volatile];
}
