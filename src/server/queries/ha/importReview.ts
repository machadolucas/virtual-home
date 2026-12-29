import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetHaLink, haArea, haDevice, haEntity, haReview, location, locationMapping } from "@/db/schema";
import { productKey } from "@/domain/productKey";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { normaliseSearchText } from "@/features/search/terms";
import { equipmentDirectoryLocationId } from "../equipmentHouse";

type Owner = { id: string; name: string; wholeDevice: boolean };
type Device = typeof haDevice.$inferSelect;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Sharing by just one reading counts too. Never pick an arbitrary first owner of shared hardware. */
export function importOwners(tx: Db, deviceIds?: string[]) {
  const source = sql<string | null>`coalesce(${assetHaLink.haDeviceId}, ${haEntity.deviceId})`;
  const rows = tx.select({
    deviceId: source, id: asset.id, name: asset.name,
    wholeDevice: sql<number>`max(${assetHaLink.linkKind} = 'device')`,
  }).from(assetHaLink)
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(and(inArray(assetHaLink.linkState, ["active", "renamed"]), deviceIds ? inArray(source, deviceIds) : undefined))
    .groupBy(source, asset.id)
    .orderBy(asc(asset.name), asc(asset.id)).all();
  const grouped = new Map<string, Owner[]>();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const owners = grouped.get(row.deviceId) ?? [];
    owners.push({ id: row.id, name: row.name, wholeDevice: Boolean(row.wholeDevice) });
    grouped.set(row.deviceId, owners);
  }
  return grouped;
}

/** Use the same complete registry scope for browsing and saving, irrespective of search and
 * visibility filters. Fetch liveness here too so browsing still scans the entity table once. */
export function importReadings(tx: Db, deviceIds: string[]) {
  const rows = tx.select({
    deviceId: haEntity.deviceId, registryId: haEntity.registryId, address: haEntity.entityId,
    platform: haEntity.platform, uniqueId: haEntity.uniqueId, domain: haEntity.domain,
    areaId: haEntity.areaId, name: haEntity.name, original: haEntity.originalName,
    deviceClass: haEntity.deviceClass, originalClass: haEntity.originalDeviceClass,
    unit: haEntity.unitOfMeasurement, category: haEntity.entityCategory,
    disabledBy: haEntity.disabledBy, hiddenBy: haEntity.hiddenBy, ignored: haReview.ignored,
    liveState: haEntity.liveState, liveRestored: haEntity.liveRestored, liveAtMs: haEntity.liveAtMs,
  }).from(haEntity)
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId), eq(haReview.ignored, true)))
    .where(and(isNull(haEntity.removedAtMs), inArray(haEntity.deviceId, deviceIds)))
    .orderBy(asc(haEntity.deviceId), asc(haEntity.registryId)).all();
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const readings = grouped.get(row.deviceId) ?? [];
    readings.push(row);
    grouped.set(row.deviceId, readings);
  }
  return grouped;
}

/** Use every active registry reading, even if hidden, to preserve devices shared by integrations.
 * An identifier can establish the integration when the device has no active readings. */
export function isUnifiOnlyDevice(device: Pick<Device, "identifiersJson">, readings: readonly { platform: string | null }[]) {
  if (readings.length) return readings.every(reading => reading.platform === "unifi");
  if (!device.identifiersJson) return false;
  try {
    const identifiers: unknown = JSON.parse(device.identifiersJson);
    return Array.isArray(identifiers) && identifiers.length > 0 && identifiers.every(
      identifier => Array.isArray(identifier) && identifier[0] === "unifi",
    );
  } catch {
    return false;
  }
}

export type PossibleEquipment = { id: string; name: string; room: string; roomId: string };

function uniqueProducts<T extends { manufacturer: string | null; model: string | null; roomId: string }>(rows: T[]) {
  const unique = new Map<string, T | null>();
  for (const row of rows) {
    const product = productKey(row.manufacturer, row.model);
    if (!product) continue;
    const key = JSON.stringify([row.roomId, product]);
    unique.set(key, unique.has(key) ? null : row);
  }
  return unique;
}

/** A hint only. Count siblings before filters, including ignored devices and units already linked.
 * Never confuse a search with evidence that the hardware is unique. */
export function possibleEquipment(tx: Db) {
  const pairs = new Map<string, PossibleEquipment>();
  const units = uniqueProducts(tx.select({
    id: asset.id, name: asset.name, room: location.name, roomId: location.id,
    manufacturer: asset.manufacturer, model: asset.modelName,
    links: sql<number>`count(${assetHaLink.id})`,
  }).from(asset)
    .innerJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(assetHaLink, eq(assetHaLink.assetId, asset.id))
    .where(and(inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId),
      eq(asset.isVirtual, false), eq(location.kind, "room"), eq(location.needsReconciliation, false)))
    .groupBy(asset.id).all());
  if (!units.size) return pairs;
  const devices = uniqueProducts(tx.select({
    id: haDevice.deviceId, manufacturer: haDevice.manufacturer, model: haDevice.model,
    disabled: haDevice.disabledBy, roomId: locationMapping.locationId,
  }).from(haDevice)
    .innerJoin(haArea, eq(haArea.areaId, haDevice.areaId))
    .innerJoin(locationMapping, eq(locationMapping.haId, haArea.areaId))
    .where(and(eq(locationMapping.haKind, "area"), eq(locationMapping.source, "confirmed"),
      isNull(haArea.removedAtMs), isNull(haDevice.removedAtMs), sql`coalesce(${haDevice.entryType}, '') <> 'service'`))
    .all());
  for (const [key, unit] of units) {
    const device = devices.get(key);
    if (!unit || unit.links || !device || device.disabled) continue;
    pairs.set(device.id, { id: unit.id, name: unit.name, room: unit.room, roomId: unit.roomId });
  }
  return pairs;
}

/** Keep hardware identifiers on the server. Ordinary readings and sync timestamps are irrelevant. */
export function importReviewKey(device: Device, owners: Owner[], readings: ReturnType<typeof importReadings>, possible?: PossibleEquipment) {
  const scope = (readings.get(device.deviceId) ?? []).map(r => [r.registryId, r.address, r.platform, r.uniqueId, r.domain, r.areaId,
    r.name, r.original, r.deviceClass, r.originalClass, r.unit, r.category, r.disabledBy, r.hiddenBy, r.ignored]);
  return hash([device.deviceId, device.name, device.nameByUser, device.manufacturer, device.model,
    device.areaId, device.entryType, device.disabledBy, device.identifiersJson, device.connectionsJson,
    device.canonicalBatteryEntityId, owners, scope, ...(possible ? [possible] : [])]);
}

/** Offer only current equipment. Preserve the reviewed primary and check a renamed or moved target. */
export function importTargets(tx: Db, assetId?: string) {
  const rows = tx.select({
    id: asset.id, name: asset.name, locationId: location.id, room: location.name, status: asset.status,
    manufacturer: asset.manufacturer, model: asset.modelName,
    primary: sql<string | null>`max(case when ${assetHaLink.role} = 'primary' then ${assetHaLink.id} end)`,
    primaryKind: sql<string | null>`max(case when ${assetHaLink.role} = 'primary' then ${assetHaLink.linkKind} end)`,
    battery: sql<string | null>`max(case when ${assetHaLink.role} = 'battery_level' then ${assetHaLink.id} end)`,
    missingCount: sql<number>`count(case when ${assetHaLink.linkState} = 'missing' then 1 end)`,
    isVirtual: asset.isVirtual, locationKind: location.kind, needsReconciliation: location.needsReconciliation,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(assetHaLink, eq(assetHaLink.assetId, asset.id))
    .where(and(inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId),
      assetId ? eq(asset.id, assetId) : undefined))
    .groupBy(asset.id).orderBy(asc(asset.name), asc(asset.id)).all();
  const references = duplicateReferences(rows, row => normaliseSearchText(row.name).replace(/\s+/gu, " "));
  return rows.map(({ isVirtual, locationKind, needsReconciliation, missingCount, ...row }) => {
    // Keep repair counts, ranking hints and duplicate labels out of the review key.
    // The save reads just the chosen ID.
    const reference = references.get(row.id);
    const product = isVirtual ? null : productKey(row.manufacturer, row.model);
    const roomId = !isVirtual && locationKind === "room" && !needsReconciliation ? row.locationId : null;
    return {
      value: row.id, label: row.name, ...(missingCount > 0 && { missingCount }),
      hint: [row.room, row.manufacturer, row.model, row.status === "planned" && "Planned", reference].filter(Boolean).join(" · "),
      ...(roomId && { roomId }), ...(product && { product }), ...(reference && { reference }),
      primaryKind: row.primaryKind, hasBattery: Boolean(row.battery), reviewKey: hash(row),
    };
  });
}
