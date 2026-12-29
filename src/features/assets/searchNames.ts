import { matchesSearchTerms } from "@/features/search/terms";

export interface EquipmentSearchNames {
  previous: string[];
  addresses: string[];
  formerAddresses: string[];
  deviceReadings: string[];
  formerDeviceReadings: string[];
}

/** One real name must match all the words. An address only matches when pasted in full. */
export function equipmentMatchReason(names: EquipmentSearchNames | undefined, terms: string[]): { label: string; connections: boolean } | null {
  if (!names || !terms.length) return null;
  if (terms.length === 1 && terms[0]!.includes(".")) {
    const address = terms[0]!;
    if (names.addresses.includes(address)) return { label: `Home Assistant · ${address}`, connections: true };
    if (names.formerAddresses.includes(address)) return { label: `Previous Home Assistant ID · ${address}`, connections: true };
    if (names.deviceReadings.includes(address)) return { label: `Device reading · ${address}`, connections: true };
    if (names.formerDeviceReadings.includes(address)) return { label: `Previous device reading · ${address}`, connections: true };
  }
  const former = names.previous.find(title => matchesSearchTerms(terms, [title]));
  return former ? { label: `Previously “${former}”`, connections: false } : null;
}
