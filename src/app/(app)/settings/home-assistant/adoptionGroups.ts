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

/** Use the same evidence for the full guide and for a narrower result set. */
export function adoptionKind(device: BrowserDevice): BrowserDevice["adoption"] {
  const status = device.adoption;
  if (!status || device.ignored || device.linkedAssetId || device.owners.length || device.entryType === "service") return;
  if (status === "check") return "check";
  if (status === "place") return canPlaceTogether(device) ? "place" : "check";
  if (!confirmedRoom(device) || !device.suggestedLocationName || Boolean(device.possible) !== (status === "match")) return;
  return status;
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
export function adoptionGroups(groups: readonly BrowserFloor[], entities: Record<string, BrowserEntity[]>,
  matched?: ReadonlyMap<string, string>) {
  const batches: AdoptionBatch[] = [];
  const check: BrowserDevice[] = [];
  const place: BrowserDevice[] = [];
  for (const floor of groups) for (const area of floor.areas) {
    const savedRoom = area.areaId !== null ? matched?.get(area.areaId) : undefined;
    if (matched && !savedRoom) continue;
    const current = new Map<string, AdoptionBatch>();
    for (const device of area.devices) {
      if (matched && savedRoom !== confirmedRoom(device)) continue;
      const status = adoptionKind(device);
      if (!status) continue;
      if (status === "check") { check.push(device); continue; }
      if (status === "place") { place.push(device); continue; }
      const room = confirmedRoom(device);
      if (!room || !device.suggestedLocationName) continue;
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

export type ReadyRoom = Pick<AdoptionBatch, "name" | "area" | "devices"> & { id: string };
export type AcrossRoomGroup = { type: string; rooms: ReadyRoom[]; count: number };

/** Reunite split batches by confirmed room ID. Keep the existing suggestions and
 * their duplicate checks authoritative, even beyond the first visible device page. */
export function acrossRoomGroups(batches: readonly AdoptionBatch[]): AcrossRoomGroup[] {
  const grouped = new Map<string, Map<string, ReadyRoom>>();
  const seen = new Set<string>();
  for (const batch of batches) {
    // The catch-all can contain unrelated units such as a vacuum and a blind.
    if (batch.status !== "ready" || batch.type === "Equipment") continue;
    for (const device of batch.devices) {
      const id = confirmedRoom(device);
      if (!id || seen.has(device.deviceId)) continue;
      seen.add(device.deviceId);
      const rooms = grouped.get(batch.type) ?? new Map<string, ReadyRoom>();
      const room: ReadyRoom = rooms.get(id) ?? { id, name: batch.name, area: batch.area, devices: [] };
      room.devices.push(device);
      rooms.set(id, room);
      grouped.set(batch.type, rooms);
    }
  }
  const choices: AcrossRoomGroup[] = [];
  for (const [type, group] of grouped) {
    if (group.size < 2) continue;
    const rooms = [...group.values()].sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name));
    choices.push({ type, rooms, count: rooms.reduce((sum, room) => sum + room.devices.length, 0) });
  }
  return choices.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

export function adoptionPicks(batch: Pick<AdoptionBatch, "devices"> & {
  status: AdoptionBatch["status"] | "place"; placement?: PickedDevice["placement"];
},
  entities: Record<string, BrowserEntity[]>) {
  const picks = new Map<string, PickedDevice>();
  for (const device of batch.devices) {
    if (batch.status === "place" && !canPlaceTogether(device)) continue;
    const readings = entities[device.deviceId] ?? [];
    picks.set(device.deviceId, { device, reference: deviceReference(device, readings),
      category: suggestedCategory(device, readings), readings: [], guided: batch.status,
      ...(batch.status === "place" && batch.placement && { placement: batch.placement }) });
  }
  return picks;
}
