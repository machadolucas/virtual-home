import "server-only";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { assetHaLink, haEntity, type haDevice } from "@/db/schema";
import { productIdentifier, productKey } from "@/domain/productKey";
import { normaliseSearchText } from "@/features/search/terms";
import { importReadings, type importCatalog, type PossibleEquipment } from "./importReview";

export type Adoption = "ready" | "match" | "check" | "place";
type Catalog = ReturnType<typeof importCatalog>;
type Device = Catalog["devices"][number];
type Readings = ReturnType<typeof importReadings>;
type Reading = NonNullable<ReturnType<Readings["get"]>>[number];

// Keep this intentionally narrower than the normal browser. A registry entry, a configuration
// switch or a diagnostic battery by itself isn't evidence of useful primary hardware.
const equipmentDomains = new Set([
  "light", "switch", "fan", "climate", "humidifier", "water_heater", "vacuum", "lawn_mower",
  "cover", "lock", "valve", "media_player", "camera", "alarm_control_panel",
]);
const measurements = new Set([
  "temperature", "humidity", "illuminance", "moisture", "pressure", "atmospheric_pressure",
  "carbon_dioxide", "carbon_monoxide", "pm1", "pm25", "pm10", "volatile_organic_compounds",
  "power", "energy", "current", "voltage", "water", "gas", "volume_flow_rate", "distance",
]);
const contacts = new Set([
  "door", "garage_door", "window", "opening", "lock", "motion", "occupancy", "presence",
  "moisture", "smoke", "gas", "carbon_monoxide", "safety", "vibration", "tamper",
]);
const software = new Set([
  "unifi", "template", "group", "helper", "homeassistant", "hassio", "systemmonitor", "uptime",
  "mobile_app", "integration", "utility_meter", "statistics", "derivative", "min_max", "trend",
]);

/** A missing reading can still identify its device. Leave those histories for the repair review. */
export function missingImportDevices(tx: Db) {
  return new Set(tx.select({ device: assetHaLink.haDeviceId, parent: haEntity.deviceId })
    .from(assetHaLink).leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(eq(assetHaLink.linkState, "missing")).all().map(row => row.device ?? row.parent));
}

/** Manual pairing also covers event controls and diagnostic-only remotes without
 * a continuously reported primary measurement. Require a visible hardware entry. */
export function canPairDevice(
  device: typeof haDevice.$inferSelect, readings: Readings, owners: ReadonlyMap<string, unknown>,
  ignored: ReadonlySet<string>, missing: ReadonlySet<string | null>,
) {
  const { deviceId } = device;
  return device.removedAtMs === null && device.entryType === null && device.disabledBy === null &&
    !owners.has(deviceId) && !ignored.has(deviceId) && !missing.has(deviceId) &&
    !!readings.get(deviceId)?.some(row => row.disabledBy === null && row.hiddenBy === null &&
      !row.ignored && !!row.platform && !software.has(row.platform));
}

export function primaryHardwareReading(row: Pick<Reading, "platform" | "domain" | "deviceClass" | "originalClass"
  | "disabledBy" | "hiddenBy" | "ignored" | "category" | "liveState" | "liveRestored" | "liveAtMs">) {
  if (row.disabledBy !== null || row.hiddenBy !== null || row.ignored || row.category !== null
    || !row.platform || software.has(row.platform) || row.liveAtMs === null || row.liveRestored
    || !row.liveState?.trim() || /^(unknown|unavailable|none|null)$/i.test(row.liveState.trim())) return false;
  const kind = row.deviceClass ?? row.originalClass ?? "";
  if (row.domain === "sensor") return measurements.has(kind);
  if (row.domain === "binary_sensor") return contacts.has(kind);
  return equipmentDomains.has(row.domain);
}

function nameKey(title: string | null) {
  return normaliseSearchText(title ?? "").replace(/\s+/gu, " ");
}

function roomKey(roomId: string | null, label: string) {
  return JSON.stringify([roomId, label]);
}

function title(device: Device) {
  return nameKey(device.nameByUser ?? device.name);
}

/** Build the same indexes before search and inside the write lock. Existing physical siblings of
 * the same model only clear a conflict with a current whole-device link in the same room. */
export function adoptionIndex(tx: Db, catalog: Catalog, readings: Readings, reviewedIds?: string[],
  missing = missingImportDevices(tx)) {
  const devices = new Map(catalog.devices.map(device => [device.id, device]));
  const names = new Map<string, number>();
  const addName = (roomId: string | null, name: string) => {
    const key = roomKey(roomId, name);
    names.set(key, (names.get(key) ?? 0) + 1);
  };
  for (const device of catalog.devices) addName(device.roomId, title(device));

  // The browser has already read every device. A write only reads the selected devices, so
  // fetch the matching siblings' evidence together, never once per selected item.
  const products = new Set<string>();
  if (reviewedIds) {
    for (const id of reviewedIds) {
      const device = devices.get(id);
      const product = device && productKey(device.manufacturer, device.model);
      if (device?.roomId && product) products.add(roomKey(device.roomId, product));
    }
  }
  const siblings = new Set<string>();
  for (const unit of catalog.units) {
    addName(unit.roomId, nameKey(unit.name));
    if (!products.size || !unit.primaryDeviceId || readings.has(unit.primaryDeviceId)) continue;
    const product = productKey(unit.manufacturer, unit.model);
    if (product && products.has(roomKey(unit.roomId, product))) siblings.add(unit.primaryDeviceId);
  }
  const extra = siblings.size ? importReadings(tx, [...siblings]) : undefined;
  const conflicts = new Set<string>();
  for (const unit of catalog.units) {
    const product = productKey(unit.manufacturer, unit.model);
    if (!product) continue;
    const sibling = unit.primaryDeviceId && devices.get(unit.primaryDeviceId);
    if (!unit.missing && sibling && sibling.roomId && sibling.roomId === unit.roomId && !sibling.disabled
      && (readings.get(sibling.id) ?? extra?.get(sibling.id))?.some(primaryHardwareReading)) continue;
    conflicts.add(roomKey(unit.roomId, product));
  }

  return (deviceId: string, possible?: PossibleEquipment): Adoption | undefined => {
    const device = devices.get(deviceId);
    if (!device || device.disabled !== null) return;
    const name = title(device);
    if (!productIdentifier(name) || name === "unavailable") return;
    const useful = readings.get(deviceId)?.filter(primaryHardwareReading);
    if (!useful?.length) return;
    const { roomId } = device;
    if (!roomId) return "place";
    if (missing.has(deviceId) || useful.some(row => row.areaId !== null && row.areaId !== device.areaId)) return "check";
    const product = productKey(device.manufacturer, device.model);
    // The device and its one exact match may legitimately share a name. A third record or
    // an unplaced copy still merits a manual look, even if a product hint was possible.
    const expectedNames = possible && nameKey(possible.name) === name ? 2 : 1;
    if ((names.get(roomKey(roomId, name)) ?? 0) > expectedNames || names.has(roomKey(null, name))
      || (product && conflicts.has(roomKey(null, product)))) return "check";
    if (possible) return "match";
    if (product && conflicts.has(roomKey(roomId, product))) return "check";
    return "ready";
  };
}
