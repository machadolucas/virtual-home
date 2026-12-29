import "server-only";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetConsumable } from "@/db/schema/assets";
import { part } from "@/db/schema/inventory";

/** Read one installed unit's saved amounts only when its work editor asks for them. */
export function readEquipmentSupplies(db: Db, assetId: string) {
  return db.select({
    id: assetConsumable.id, partId: part.id, name: part.name, role: assetConsumable.role,
    qtyMilli: assetConsumable.qtyMilli, unit: part.unit, isKit: part.isKit, trackingMode: part.trackingMode,
    spec: part.spec, productCode: part.productCode,
  }).from(assetConsumable)
    .innerJoin(asset, eq(asset.id, assetConsumable.assetId))
    .innerJoin(part, eq(part.id, assetConsumable.partId))
    .where(and(eq(assetConsumable.assetId, assetId), eq(asset.status, "installed"), isNull(part.archivedAtMs)))
    .orderBy(asc(part.name), asc(part.id), asc(assetConsumable.role)).all();
}

export type EquipmentSupply = ReturnType<typeof readEquipmentSupplies>[number];
