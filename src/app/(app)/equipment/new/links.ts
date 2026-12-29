export const createdEquipmentMarker = "#open-created-equipment=";

export function equipmentDirectoryHref(locationId?: string) {
  return locationId ? `/equipment?location=${encodeURIComponent(locationId)}` as const : "/equipment";
}

export function createdEquipmentHubHref(id: string, locationId?: string) {
  return `${equipmentDirectoryHref(locationId)}${createdEquipmentMarker}${encodeURIComponent(id)}` as const;
}

export function equipmentImportHref(locationId?: string) {
  return locationId
    ? `/home-assistant?importLocation=${encodeURIComponent(locationId)}` as const
    : "/home-assistant";
}

/** Only import filters follow a legacy Settings link. Keep repeated room IDs for validation. */
export function equipmentImportFilters(params: Record<string, string | string[] | undefined>) {
  const filters = new URLSearchParams();
  for (const key of ["importLocation", "q", "hidden", "dead", "ignored"]) {
    const value = params[key];
    if (typeof value === "string") filters.append(key, value);
    else if (value) for (const entry of value) filters.append(key, entry);
  }
  return filters;
}
