export const PROPERTY_SLUG = "property";
export const WHOLE_PROPERTY_LABEL = "Whole property";
/** An explicit form choice before a persistent location exists. Never stored in a foreign key. */
export const NEW_PROPERTY_TARGET = "property:whole";

export function wholeProperty<T extends { kind: string; slug: string }>(places: readonly T[]): T | "missing" | "ambiguous" {
  const canonical = places.find(place => place.slug === PROPERTY_SLUG);
  if (canonical) return canonical.kind === "property" ? canonical : "ambiguous";
  const roots = places.filter(place => place.kind === "property");
  return roots.length > 1 ? "ambiguous" : roots[0] ?? "missing";
}
