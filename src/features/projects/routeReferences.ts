/** Assign identifiers on the complete list, before grouping by floor, system or filter.
 * A route can have many vertices in the same room and appear in more than one floor. */
export function routeReferences(rows: readonly { id: string; name: string; medium: string }[]) {
  const references = new Map<string, string>();
  const groups = Map.groupBy(rows, row => JSON.stringify([row.name.normalize().trim().toLowerCase(), row.medium]));
  for (const group of groups.values()) {
    const ids = new Set(group.map(row => row.id));
    if (ids.size < 2) continue;
    const suffixes = Map.groupBy([...ids], id => id.slice(-8));
    for (const [suffix, matches] of suffixes) {
      for (const id of matches) references.set(id, "Ref " + (matches.length === 1 && id.length > 8 ? "…" + suffix : id));
    }
  }
  return references;
}
