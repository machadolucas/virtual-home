import type { AssetCategory, HaLinkRole } from "@/db/schema";
import type { BrowserDevice, BrowserEntity } from "./RegistryBrowser";

export type PickedDevice = {
  device: BrowserDevice;
  category: AssetCategory;
  readings: { registryId: string; address: string; role: HaLinkRole }[];
  changed?: boolean;
  matchChoice?: "existing" | "separate";
  guided?: "ready" | "match" | "place";
  placement?: { value: string; reviewKey: string };
  roomConflict?: boolean;
  reference?: string;
};

export function deviceTitle(device: BrowserDevice) {
  return device.nameByUser ?? device.name ?? device.deviceId;
}

export function deviceReference(device: BrowserDevice, entities: readonly BrowserEntity[]) {
  return entities.find(row => !row.ignored && !row.hiddenBy && !row.disabledBy && !row.entityCategory)?.entityId
    ?? entities.find(row => !row.ignored && !row.hiddenBy && !row.disabledBy)?.entityId
    ?? `Device …${device.deviceId.slice(-8)}`;
}

export function duplicateNames(devices: Iterable<BrowserDevice>) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const device of devices) {
    const key = deviceTitle(device).trim().toLowerCase();
    if (seen.has(key)) repeated.add(key);
    else seen.add(key);
  }
  return (device: BrowserDevice) => repeated.has(deviceTitle(device).trim().toLowerCase());
}

export function confirmedRoom(device: BrowserDevice) {
  return device.entryType !== "service" && device.suggestedLocationSource === "confirmed"
    ? device.suggestedLocationId : null;
}

// Suggestions only concern how equipment is filed. Never infer a control or sensor binding.
export function suggestedCategory(device: BrowserDevice, entities: readonly BrowserEntity[]): AssetCategory {
  if (device.entryType === "service") return "software";
  const categories = new Set<AssetCategory>();
  for (const entity of entities) {
    if (entity.disabledBy || entity.hiddenBy || entity.ignored || entity.entityCategory) continue;
    if (entity.domain === "light") categories.add("electrical");
    if (entity.domain === "climate" || entity.domain === "fan") categories.add("hvac");
    if (entity.domain === "lock" || (entity.domain === "binary_sensor" &&
        ["smoke", "gas", "carbon_monoxide", "safety"].includes(entity.deviceClass ?? ""))) categories.add("safety");
  }
  return categories.size === 1 ? [...categories][0]! : "appliance";
}

export function chooseReading(item: PickedDevice, entity: BrowserEntity, role: HaLinkRole | null): PickedDevice {
  const readings = item.readings.filter(reading => reading.registryId !== entity.registryId &&
    (!(role === "primary" || role === "battery_level") || reading.role !== role));
  if (role) readings.push({ registryId: entity.registryId, address: entity.entityId, role });
  return { ...item, readings };
}

export function needsReview(item: PickedDevice, current: BrowserDevice | undefined) {
  return !!item.changed || !!current && (item.device.reviewKey !== current.reviewKey ||
    (item.guided !== undefined && item.guided !== current.adoption) ||
    confirmedRoom(item.device) !== confirmedRoom(current) || !!current.ignored || !!current.linkedAssetId);
}

export function importChunks(accountId: string, picks: PickedDevice[], key: string, reviewedDestination?: PickedDevice["placement"]) {
  const chunks = [];
  for (let i = 0; i < picks.length; i += 50) {
    const rows = picks.slice(i, i + 50);
    const devices = rows.map(({ device, category, readings, matchChoice, guided, placement }) => ({
      ...(guided && { guided }),
      ...(guided === "place" && placement && { placement }),
      ...(matchChoice && { matchChoice }),
      deviceId: device.deviceId, deviceKey: device.reviewKey, mappedLocationId: confirmedRoom(device),
      category, entities: readings.map(({ registryId, role }) => ({ registryId, role })),
    }));
    chunks.push({ rows, input: { accountId, devices, category: "appliance", useMappedLocation: true,
      ...(reviewedDestination && { reviewedDestination }),
      idempotencyKey: `bulk-${key}-${i / 50}` } });
  }
  return chunks;
}

type Chunk = ReturnType<typeof importChunks>[number];
type Receipt = { ok: true; data: { createdCount: number; linkedCount?: number; skipped: { deviceId: string; reason: string }[] } }
  | { ok: false; error: string };
export type ImportProgress = {
  created: number;
  linked?: number;
  // Keep the reviewed device references with the receipts that can resolve their saved equipment.
  confirmed?: { requestId: string; devices: { deviceId: string; reference: string }[] }[];
  skipped: { device: BrowserDevice; reason: string }[];
  remaining: PickedDevice[];
  failure?: string;
  // A retry sends the identical request for the interrupted chunk first. Its receipt decides
  // which devices have already been created. Later chunks were never sent.
  uncertain?: Chunk[];
};

export async function saveChunks(
  chunks: Chunk[],
  send: (input: Chunk["input"]) => Promise<Receipt>,
  progress: (done: number) => void,
  previous?: ImportProgress,
): Promise<ImportProgress> {
  const result: ImportProgress = {
    created: previous?.created ?? 0,
    ...(previous?.linked && { linked: previous.linked }),
    ...(previous?.confirmed && { confirmed: [...previous.confirmed] }),
    skipped: [...(previous?.skipped ?? [])],
    // Only an exact replay omits changed rows from its input. An edited retry supplies a fresh selection.
    remaining: previous?.uncertain ? previous.remaining.filter(row => row.changed || row.roomConflict) : [],
  };
  for (const [index, chunk] of chunks.entries()) {
    let reply: Receipt;
    try {
      reply = await send(chunk.input);
    } catch {
      reply = { ok: false, error: "internal" };
    }
    if (!reply.ok) {
      const remaining = chunks.slice(index);
      result.remaining.push(...remaining.flatMap(part => part.rows));
      result.failure = reply.error;
      if (reply.error === "internal" || (index === 0 && previous?.uncertain)) result.uncertain = remaining;
      return result;
    }
    const requestId = chunk.input.idempotencyKey;
    if (result.confirmed?.some(receipt => receipt.requestId === requestId)) continue;
    const skipped = new Map(reply.data.skipped.map(item => [item.deviceId, item.reason]));
    result.created += reply.data.createdCount;
    if (reply.data.linkedCount) result.linked = (result.linked ?? 0) + reply.data.linkedCount;
    const devices: { deviceId: string; reference: string }[] = [];
    for (const row of chunk.rows) {
      const reason = skipped.get(row.device.deviceId);
      if (reason === "ha_import_changed") result.remaining.push({ ...row, changed: true });
      else if (reason === "ha_import_room_conflict") result.remaining.push({ ...row, roomConflict: true });
      else if (reason !== undefined) result.skipped.push({ device: row.device, reason });
      else devices.push({ deviceId: row.device.deviceId, reference: row.reference ?? deviceReference(row.device, []) });
    }
    // Keep the counts for the summary, but never offer an incomplete or ambiguous batch for grouping.
    if (devices.length && devices.length === reply.data.createdCount + (reply.data.linkedCount ?? 0)
      && devices.length + reply.data.skipped.length === chunk.rows.length
      && new Set(devices.map(device => device.deviceId)).size === devices.length) {
      (result.confirmed ??= []).push({ requestId, devices });
    }
    progress(result.created + (result.linked ?? 0) + result.skipped.length + result.remaining.length);
  }
  return result;
}
