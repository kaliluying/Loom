/** Text blocks from a string or a content array. Other blocks are dropped. */
export function importerContentText(
  content: string | Array<Record<string, unknown>> | undefined,
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}
