import type { BrowserDevice, BrowserEntity, BrowserFloor } from "./RegistryBrowser";
import { confirmedRoom, deviceReference, deviceTitle, suggestedCategory, type PickedDevice } from "./importBatch";

export type AdoptionBatch = {
  status: "ready" | "match";
  name: string;
  area: string;
  type: string;
  devices: BrowserDevice[];
  latest: number;
};

// A confirmed zone or other non-room mapping belongs in the individual editor.
export function canPlaceTogether(device: BrowserDevice) {
  return device.adoption === "place" && device.suggestedLocationSource !== "confirmed"
    && !device.possible && !device.ignored && !device.linkedAssetId && !device.owners.length
    && device.entryType !== "service";
}

function deviceType(entities: readonly BrowserEntity[]) {
  const active = new Set(entities.filter(row =>
    row.liveness === "live" && !row.disabledBy && !row.hiddenBy && !row.ignored && !row.entityCategory,
  ).map(row => row.domain));
  if (active.has("light")) return "Lighting";
  if (active.has("climate") || active.has("fan") || active.has("water_heater")) return "Climate";
  if (active.has("camera")) return "Cameras";
  if (active.has("lock")) return "Locks";
  if (active.has("switch")) return "Switches";
  if (active.has("binary_sensor") || active.has("sensor")) return "Sensors";
  return "Equipment";
}

/** Use the confirmed location identity, never just its label. Each suggestion fits one save. */
export function adoptionGroups(groups: readonly BrowserFloor[], entities: Record<string, BrowserEntity[]>) {
  const batches: AdoptionBatch[] = [];
  const check: BrowserDevice[] = [];
  const place: BrowserDevice[] = [];
  for (const floor of groups) for (const area of floor.areas) {
    const current = new Map<string, AdoptionBatch>();
    for (const device of area.devices) {
      const status = device.adoption;
      if (!status || device.ignored || device.linkedAssetId || device.owners.length || device.entryType === "service") continue;
      if (status === "check") { check.push(device); continue; }
      if (status === "place") {
        if (canPlaceTogether(device)) place.push(device);
        else check.push(device);
        continue;
      }
      const room = confirmedRoom(device);
      if (!room || !device.suggestedLocationName || Boolean(device.possible) !== (status === "match")) continue;
      const type = status === "match" ? "Possible matches" : deviceType(entities[device.deviceId] ?? []);
      const key = JSON.stringify([status, room, type]);
      let batch = current.get(key);
      if (!batch || batch.devices.length >= 50) {
        batch = {
          status, type, name: device.suggestedLocationName,
          area: [floor.floorId && floor.floorName, area.areaName !== device.suggestedLocationName && area.areaName].filter(Boolean).join(" · "),
          devices: [], latest: 0,
        };
        batches.push(batch);
        current.set(key, batch);
      }
      batch.latest = Math.max(batch.latest, device.firstSeenMs ?? 0);
      batch.devices.push(device);
    }
  }
  // Resolve likely duplicates before offering new records. Within each set, lead with new arrivals.
  batches.sort((a, b) => Number(b.status === "match") - Number(a.status === "match") ||
    b.latest - a.latest || b.devices.length - a.devices.length);
  const recent = (a: BrowserDevice, b: BrowserDevice) => (b.firstSeenMs ?? 0) - (a.firstSeenMs ?? 0) ||
    deviceTitle(a).localeCompare(deviceTitle(b));
  return { batches, check: check.sort(recent), place: place.sort(recent) };
}

export function adoptionPicks(batch: Pick<AdoptionBatch, "devices"> & { status: AdoptionBatch["status"] | "place" },
  entities: Record<string, BrowserEntity[]>) {
  const picks = new Map<string, PickedDevice>();
  for (const device of batch.devices) {
    if (batch.status === "place" && !canPlaceTogether(device)) continue;
    const readings = entities[device.deviceId] ?? [];
    picks.set(device.deviceId, { device, reference: deviceReference(device, readings),
      category: suggestedCategory(device, readings), readings: [], guided: batch.status });
  }
  return picks;
}
