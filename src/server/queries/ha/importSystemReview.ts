import "server-only";
import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { Db } from "@/db/client";
import { asset, assetHaLink, haDevice, idempotencyKey, location } from "@/db/schema";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { HA_BULK_IMPORT_RECEIPT_PREFIX } from "@/server/api/action";
import { listSystemChoices } from "@/server/queries/assets/systemChoices";
import { equipmentDirectoryLocationId, equipmentHouseSymbols } from "@/server/queries/equipmentHouse";

export const importSystemReviewInput = z.object({
  accountId: z.string().min(1).max(240),
  requestIds: z.array(z.string().min(8).max(200)).min(1).max(SYSTEM_MEMBER_LIMIT),
  expectedCount: z.number().int().min(1).max(SYSTEM_MEMBER_LIMIT),
});
export type ImportSystemReviewInput = z.infer<typeof importSystemReviewInput>;

export function importReceiptKey(userId: string, requestId: string) {
  return HA_BULK_IMPORT_RECEIPT_PREFIX + createHash("sha256").update(JSON.stringify([userId, requestId])).digest("hex");
}

const unit = z.object({
  assetId: z.string().min(1),
  deviceId: z.string().min(1),
  linkId: z.string().min(1),
});
export type ImportedUnit = z.infer<typeof unit>;

const receipt = z.object({
  payload: z.string().regex(/^[a-f0-9]{64}$/),
  result: z.object({
    createdCount: z.number().int().nonnegative(),
    linkedCount: z.number().int().nonnegative().optional(),
    skipped: z.array(z.object({ deviceId: z.string() })),
  }),
  units: z.array(unit).min(1).max(50),
});

function savedUnits(json: string): ImportedUnit[] | null {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return null; }
  const parsed = receipt.safeParse(value);
  if (!parsed.success) return null;
  const { result, units } = parsed.data;
  if (units.length !== result.createdCount + (result.linkedCount ?? 0)) return null;
  if (result.skipped.some(skip => units.some(row => row.deviceId === skip.deviceId))) return null;
  return units;
}

/** Resolve all receipts and links in one snapshot. A device may have acquired another owner
 * or a link may have been repaired in place since the import. Never infer a replacement. */
function verifiedImportedUnits(tx: Db, { accountId, requestIds, expectedCount }: ImportSystemReviewInput, now: number) {
  const keys = requestIds.map(id => importReceiptKey(accountId, id));
  if (keys.length > expectedCount || new Set(keys).size !== keys.length) return null;
  const receipts = tx.select({ key: idempotencyKey.key, json: idempotencyKey.responseJson })
    .from(idempotencyKey).where(and(
      eq(idempotencyKey.userId, accountId), inArray(idempotencyKey.key, keys),
      gt(idempotencyKey.createdAtMs, now - 86_400_000), lte(idempotencyKey.createdAtMs, now),
    )).all();
  if (receipts.length !== keys.length) return null;
  const byKey = new Map(receipts.map(row => [row.key, row.json]));
  const units: ImportedUnit[] = [];
  for (const key of keys) {
    const saved = savedUnits(byKey.get(key)!);
    if (!saved || units.length + saved.length > expectedCount) return null;
    units.push(...saved);
  }
  const ids = new Set(units.map(row => row.assetId));
  if (units.length !== expectedCount || ids.size !== expectedCount ||
      new Set(units.map(row => row.deviceId)).size !== expectedCount) return null;

  const linked = tx.select({
    linkId: assetHaLink.id, assetId: asset.id, deviceId: haDevice.deviceId,
  }).from(assetHaLink)
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .innerJoin(haDevice, eq(haDevice.deviceId, assetHaLink.haDeviceId))
    .where(and(
      inArray(assetHaLink.id, units.map(row => row.linkId)), eq(assetHaLink.linkKind, "device"),
      inArray(assetHaLink.linkState, ["active", "renamed"]), isNull(haDevice.removedAtMs),
      isNull(asset.replacedByAssetId), inArray(asset.status, ["installed", "planned"]),
    )).all();
  const byLink = new Map(linked.map(row => [row.linkId, row]));
  for (const { assetId, linkId, deviceId } of units) {
    const current = byLink.get(linkId);
    if (!current || current.assetId !== assetId || current.deviceId !== deviceId) return null;
  }
  return units;
}

/** Call inside the membership write after comparing the account with the current session. */
export function verifiedImportAssetIds(tx: Db, input: ImportSystemReviewInput, now: number): string[] | null {
  return verifiedImportedUnits(tx, input, now)?.map(row => row.assetId) ?? null;
}

export function importSystemReview(tx: Db, input: ImportSystemReviewInput, now: number) {
  const units = verifiedImportedUnits(tx, input, now);
  if (!units) return null;
  const ids = new Set(units.map(row => row.assetId));
  const parent = alias(location, "parent");
  const details = tx.select({
    id: asset.id, name: asset.name, place: location.name,
    parentName: parent.name, kind: location.kind, assigned: asset.locationId,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(parent, eq(parent.id, location.parentId))
    .where(inArray(asset.id, [...ids])).all();
  const byId = new Map(details.map(row => [row.id, row]));
  const symbols = equipmentHouseSymbols(tx, [...ids]);
  const rows = [];
  for (const { assetId, deviceId } of units) {
    const current = byId.get(assetId);
    if (!current) return null;
    const { id, name, place, parentName, kind, assigned } = current;
    const locationPath = place && parentName && (assigned || kind !== "floor") ? `${parentName} · ${place}` : place;
    rows.push({ id, name, deviceId, locationPath, houseSymbol: symbols.get(id) ?? null });
  }
  const systems = listSystemChoices(tx).map(({ memberAssetIds, ...system }) => ({
    ...system,
    memberCount: memberAssetIds.length,
    memberAssetIds: memberAssetIds.filter(id => ids.has(id)),
  }));
  return { systems, rows };
}
