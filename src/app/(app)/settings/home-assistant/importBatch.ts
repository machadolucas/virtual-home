import type { AssetCategory, HaLinkRole } from "@/db/schema";
import type { BrowserDevice, BrowserEntity } from "./RegistryBrowser";

export type PickedDevice = {
  device: BrowserDevice;
  category: AssetCategory;
  readings: { registryId: string; address: string; role: HaLinkRole }[];
  changed?: boolean;
  matchChoice?: "existing" | "separate";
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
    confirmedRoom(item.device) !== confirmedRoom(current) || !!current.ignored || !!current.linkedAssetId);
}

export function importChunks(accountId: string, picks: PickedDevice[], key: string) {
  const chunks = [];
  for (let i = 0; i < picks.length; i += 50) {
    const rows = picks.slice(i, i + 50);
    const devices = rows.map(({ device, category, readings, matchChoice }) => ({
      ...(matchChoice && { matchChoice }),
      deviceId: device.deviceId, deviceKey: device.reviewKey, mappedLocationId: confirmedRoom(device),
      category, entities: readings.map(({ registryId, role }) => ({ registryId, role })),
    }));
    chunks.push({ rows, input: { accountId, devices, category: "appliance", useMappedLocation: true,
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
    skipped: [...(previous?.skipped ?? [])],
    remaining: (previous?.remaining ?? []).filter(row => row.changed),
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
    const skipped = new Map(reply.data.skipped.map(item => [item.deviceId, item.reason]));
    result.created += reply.data.createdCount;
    if (reply.data.linkedCount) result.linked = (result.linked ?? 0) + reply.data.linkedCount;
    for (const row of chunk.rows) {
      const reason = skipped.get(row.device.deviceId);
      if (reason === "ha_import_changed") result.remaining.push({ ...row, changed: true });
      else if (reason) result.skipped.push({ device: row.device, reason });
    }
    progress(result.created + (result.linked ?? 0) + result.skipped.length + result.remaining.length);
  }
  return result;
}
