import { matchesSearchTerms } from "@/features/search/terms";

export interface EquipmentSearchNames {
  previous: string[];
  addresses: string[];
  formerAddresses: string[];
}

/** One real name must match all the words. An address only matches when pasted in full. */
export function equipmentMatchReason(names: EquipmentSearchNames | undefined, terms: string[]): string | null {
  if (!names || !terms.length) return null;
  if (terms.length === 1 && terms[0]!.includes(".")) {
    const address = terms[0]!;
    if (names.addresses.includes(address)) return `Home Assistant · ${address}`;
    if (names.formerAddresses.includes(address)) return `Previous Home Assistant ID · ${address}`;
  }
  const former = names.previous.find(title => matchesSearchTerms(terms, [title]));
  return former ? `Previously “${former}”` : null;
}
