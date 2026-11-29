/** Builtin entries win. A remote entry with the same id is dropped. */
export function mergeCatalogEntries<T extends { id: string }>(builtin: readonly T[], remote: readonly T[]): T[] {
  const seen = new Set(builtin.map((entry) => entry.id));
  const merged = [...builtin];
  for (const entry of remote) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}
