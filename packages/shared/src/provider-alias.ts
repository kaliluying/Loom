/** Compare provider names after dropping spaces and punctuation. */
export function providerAlias(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}
