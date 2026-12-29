/** Assign identifiers on the complete list, before grouping by floor, system or filter.
 * A route can have many vertices in the same room and appear in more than one floor. */
export function routeReferences(rows: readonly { id: string; name: string; medium: string }[]) {
  return duplicateReferences(rows, row => JSON.stringify([row.name.normalize().trim().replace(/\s+/gu, " ").toLowerCase(), row.medium]));
}

/** Repeated rows for one ID do not make a duplicate. Expand colliding suffixes together. */
export function duplicateReferences<T extends { id: string }>(rows: readonly T[], key: (row: T) => string) {
  const references = new Map<string, string>();
  const groups = Map.groupBy(rows, key);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ids = new Set(group.map(row => row.id));
    if (ids.size < 2) continue;
    const suffixes = Map.groupBy([...ids], id => id.slice(-8));
    for (const [suffix, matches] of suffixes) {
      for (const id of matches) references.set(id, "Ref " + (matches.length === 1 && id.length > 8 ? "…" + suffix : id));
    }
  }
  return references;
}
