import { searchTerms } from "@/features/search/terms";

/** Prepare the catalog once. Keep punctuation inside equipment names literal. */
export function titleTargetMatcher<T extends { value: string; label: string }>(
  options: readonly T[],
): (title: string) => T | undefined {
  const candidates: { name: string; option: T }[] = [];
  for (const option of options) {
    if (!/^(asset|system):.+/.test(option.value)) continue;
    const name = searchTerms(option.label).join(" ");
    // A number or a very short code can easily occur in a date or repeat interval.
    if (!/\p{L}/u.test(name) || (name.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3) continue;
    candidates.push({ name, option });
  }

  return title => {
    const text = searchTerms(title).join(" ");
    let found: T | undefined;
    for (const { name, option } of candidates) {
      for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
        const before = text.slice(0, at);
        const after = text.slice(at + name.length);
        if (/[\p{L}\p{N}_]$/u.test(before) || /^[\p{L}\p{N}_]/u.test(after)) continue;
        if (/\p{N}$/u.test(name) && /^[.,]\p{N}/u.test(after)) continue;
        if (/^\p{N}/u.test(name) && /\p{N}[.,]$/u.test(before)) continue;
        // Even a longer or overlapping match must not win by catalog order.
        if (found) return undefined;
        found = option;
      }
    }
    return found;
  };
}
