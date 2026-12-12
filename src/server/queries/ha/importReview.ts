import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetHaLink, haDevice, haEntity, location } from "@/db/schema";
import { equipmentDirectoryLocationId } from "../equipmentHouse";

type Owner = { id: string; name: string; wholeDevice: boolean };
type Device = typeof haDevice.$inferSelect;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Sharing by just one reading counts too. Never pick an arbitrary first owner of shared hardware. */
export function importOwners(tx: Db, deviceId?: string) {
  const source = sql<string | null>`coalesce(${assetHaLink.haDeviceId}, ${haEntity.deviceId})`;
  const rows = tx.select({
    deviceId: source, id: asset.id, name: asset.name,
    wholeDevice: sql<number>`max(${assetHaLink.linkKind} = 'device')`,
  }).from(assetHaLink)
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(and(inArray(assetHaLink.linkState, ["active", "renamed"]), deviceId ? eq(source, deviceId) : undefined))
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

/** Keep hardware identifiers on the server. Ordinary readings and sync timestamps are irrelevant. */
export function importReviewKey(device: Device, owners: Owner[]) {
  return hash([device.deviceId, device.name, device.nameByUser, device.manufacturer, device.model,
    device.areaId, device.entryType, device.disabledBy, device.identifiersJson, device.connectionsJson, owners]);
}

/** Offer only current equipment. Preserve the reviewed primary and check a renamed or moved target. */
export function importTargets(tx: Db, assetId?: string) {
  const rows = tx.select({
    id: asset.id, name: asset.name, locationId: location.id, room: location.name, status: asset.status,
    manufacturer: asset.manufacturer, model: asset.modelName,
    primary: sql<string | null>`max(case when ${assetHaLink.role} = 'primary' then ${assetHaLink.id} end)`,
    primaryKind: sql<string | null>`max(case when ${assetHaLink.role} = 'primary' then ${assetHaLink.linkKind} end)`,
    battery: sql<string | null>`max(case when ${assetHaLink.role} = 'battery_level' then ${assetHaLink.id} end)`,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(assetHaLink, eq(assetHaLink.assetId, asset.id))
    .where(and(inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId),
      assetId ? eq(asset.id, assetId) : undefined))
    .groupBy(asset.id).orderBy(asc(asset.name), asc(asset.id)).all();
  return rows.map(row => ({
    value: row.id, label: row.name, hint: [row.room, row.manufacturer, row.model].filter(Boolean).join(" · "),
    primaryKind: row.primaryKind, hasBattery: Boolean(row.battery), reviewKey: hash(row),
  }));
}
