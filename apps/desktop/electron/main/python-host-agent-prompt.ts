import { findAgentMentions } from "@loom/shared";

export function preparePythonHostPrompt(
  content: string,
  params: Record<string, unknown> | null | undefined,
  allowMentionRouting = true,
) {
  const definitions = Array.isArray(params?.subagents)
    ? params.subagents.filter((item): item is {
        name: string;
        permission?: unknown;
        tools?: unknown;
        inheritTools?: unknown;
      } =>
        Boolean(item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string")
      ).filter((definition) =>
        definition.inheritTools !== true &&
        !(Array.isArray(definition.tools) && definition.tools.some((tool) => tool === "Write" || tool === "Edit"))
      )
    : [];
  const names = allowMentionRouting
    ? [...new Set(findAgentMentions(content, new Set(definitions.map(({ name }) => name))).map(({ name }) => name))]
    : [];
  return {
    content: names.length
      ? [`The user explicitly addressed these subagents: ${names.map((name) => `@${name}`).join(", ")}. Start each named subagent with the Task tool before answering, give it the relevant part of the user's request, and use its report in your response.`, content].join("\n\n")
      : content,
    subagents: params ? definitions : [{
      name: "reader",
      description: "Inspect workspace files and report relevant findings.",
      tools: ["Read", "Glob", "Grep"],
      prompt: "Use Read, Glob, and Grep to inspect the requested workspace and return a short report. Do not delegate.",
      source: "builtin",
      permission: "inherit",
    }],
    subagentProviders: params?.subagentProviders && typeof params.subagentProviders === "object"
      ? params.subagentProviders as Record<string, { id?: unknown; authKind?: unknown }>
      : {},
    thinkingLevel: params?.thinkingLevel ?? "off",
  };
}

export function oauthProviderIds(
  provider: Record<string, unknown>,
  subagentProviders: Record<string, { id?: unknown; authKind?: unknown }>,
): string[] {
  const parentId = typeof provider.id === "string" && provider.authKind === "oauth"
    ? provider.id
    : undefined;
  const children = Object.values(subagentProviders).flatMap((candidate) =>
    typeof candidate.id === "string" && candidate.authKind === "oauth" ? [candidate.id] : []
  );
  return [...new Set([...(parentId ? [parentId] : []), ...children])];
}
