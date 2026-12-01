/** Keep list searches insensitive to case, accents, and repeated whitespace between terms. */
export function normaliseSearchText(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

export function searchTerms(query: string): string[] {
  const text = normaliseSearchText(query);
  return text === "" ? [] : text.split(/\s+/);
}

/** Every term must appear somewhere in the fields, in any order. */
export function matchesSearchTerms(terms: readonly string[], fields: readonly (string | null)[]): boolean {
  if (terms.length === 0) return true;
  const text = normaliseSearchText(fields.join(" "));
  return terms.every((term) => text.includes(term));
}
