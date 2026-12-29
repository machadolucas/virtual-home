import type { BrowserDevice, BrowserFloor, Choice } from "./RegistryBrowser";

export type DeviceView = "all" | "available" | "possible" | "linked";
export const deviceViews = [
  ["all", "All"], ["available", "Available"], ["possible", "Possible matches"], ["linked", "Linked"],
] as const;

export const DEVICE_LIST_STEP = 64;

/** Limit only the mounted rows. Each area's available list still covers the full match set. */
export function shownDeviceGroups(groups: ReturnType<typeof filterDevices>["results"], limit: number) {
  let remaining = limit;
  return groups.flatMap(floor => {
    if (remaining <= 0) return [];
    const areas = floor.areas.flatMap(area => {
      if (remaining <= 0) return [];
      const devices = area.devices.slice(0, remaining);
      remaining -= devices.length;
      return [{ ...area, devices, total: area.devices.length }];
    });
    return [{ ...floor, areas }];
  });
}

export function availableForImport(device: BrowserDevice) {
  return !device.ignored && device.linkedAssetId === null;
}

export function suggestedTarget(device: BrowserDevice, destinationId: string | undefined, targetIds: ReadonlySet<string>) {
  const match = device.possible;
  if (!match || !availableForImport(device) || (destinationId && destinationId !== device.suggestedLocationId)) return;
  return targetIds.has(match.id) ? match : undefined;
}

/** Search is server-side. Area and link status narrow its result without another registry read.
 * The available count includes possible matches. Only actual, reviewed links count as linked. */
export function filterDevices(
  groups: readonly BrowserFloor[], targetIds: ReadonlySet<string>, view: DeviceView,
  selectedArea?: Choice, destinationId?: string,
) {
  const counts = { all: 0, available: 0, possible: 0, linked: 0 };
  const options: Choice[] = [{ value: "all", label: "All areas" }];
  const results = groups.flatMap(floor => {
    const areas = floor.areas.flatMap(area => {
      const value = area.areaId === null ? "none" : "area-" + area.areaId;
      const scoped = destinationId ? area.devices.filter(device => device.entryType !== "service") : area.devices;
      if (!scoped.length) return [];
      const inArea = !selectedArea || selectedArea.value === value;
      const devices = scoped.filter(device => {
        const available = availableForImport(device);
        const possible = !!suggestedTarget(device, destinationId, targetIds);
        const linked = device.linkedAssetId !== null;
        if (inArea) {
          counts.all++;
          if (available) counts.available++;
          if (possible) counts.possible++;
          if (linked) counts.linked++;
        }
        return view === "all" || (view === "available" && available) ||
          (view === "possible" && possible) || (view === "linked" && linked);
      });
      if (devices.length || selectedArea?.value === value) {
        const n = devices.length;
        const amount = view === "possible" ? `${n} possible ${n === 1 ? "match" : "matches"}`
          : view === "all" ? `${n} ${n === 1 ? "device" : "devices"}` : `${n} ${view}`;
        options.push({ value, label: area.areaName, hint: floor.floorId ? floor.floorName + " · " + amount : amount });
      }
      if (!inArea || !devices.length) return [];
      const preferred = !!destinationId && devices.some(device => device.suggestedLocationId === destinationId);
      return [{ ...area, devices, available: devices.filter(availableForImport), preferred }];
    });
    if (destinationId) areas.sort((a, b) => Number(b.preferred) - Number(a.preferred));
    return areas.length ? [{ ...floor, areas, preferred: areas.some(area => area.preferred) }] : [];
  });
  if (destinationId) results.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  // Keep the active filter visible and reversible even when a new query has no hits here.
  if (selectedArea && !options.some(o => o.value === selectedArea.value)) {
    options.push({ value: selectedArea.value, label: selectedArea.label, hint: "No matches" });
  }
  return { counts, options, results };
}
