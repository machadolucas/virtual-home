export const createdEquipmentMarker = "#open-created-equipment=";

export function equipmentDirectoryHref(locationId?: string) {
  return locationId ? `/equipment?location=${encodeURIComponent(locationId)}` as const : "/equipment";
}

export function createdEquipmentHubHref(id: string, locationId?: string) {
  return `${equipmentDirectoryHref(locationId)}${createdEquipmentMarker}${encodeURIComponent(id)}` as const;
}

export function equipmentImportHref(locationId?: string) {
  return locationId
    ? `/settings/home-assistant?importLocation=${encodeURIComponent(locationId)}` as const
    : "/settings/home-assistant#device-import";
}
