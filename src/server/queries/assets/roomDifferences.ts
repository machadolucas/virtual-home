import "server-only";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { asset, assetPlacement, householdSetting, location, modelNode, modelRevision } from "@/db/schema";

export interface RoomDifference {
  assetId: string;
  name: string;
  assignedId: string;
  assignedPath: string;
  mappedId: string;
  mappedPath: string;
  placementId: string;
  updatedAtMs: number;
}

/** Only compare verified rooms from the installed model. A floor stamp or a legacy
 * room-only placement is not a positioned marker the member can inspect in House. */
export function equipmentRoomDifferences(db: Db, ids: readonly string[]): Map<string, RoomDifference> {
  const differences = new Map<string, RoomDifference>();
  if (!ids.length) return differences;
  const assignedNode = alias(modelNode, "assigned_node");
  const mapped = alias(location, "mapped");
  const assignedParent = alias(location, "assigned_parent");
  const mappedParent = alias(location, "mapped_parent");
  const rows = db.select({
    assetId: asset.id, name: asset.name, updatedAtMs: asset.updatedAtMs, placementId: assetPlacement.id,
    assignedId: location.id, assignedName: location.name, assignedParent: assignedParent.name,
    mappedId: mapped.id, mappedName: mapped.name, mappedParent: mappedParent.name,
    x: assetPlacement.posX, y: assetPlacement.posY, z: assetPlacement.posZ,
  }).from(asset)
    .innerJoin(assetPlacement, and(eq(assetPlacement.assetId, asset.id),
      eq(assetPlacement.placementKind, "body"), eq(assetPlacement.needsReconciliation, false)))
    .innerJoin(householdSetting, and(eq(householdSetting.id, "household"),
      eq(householdSetting.currentModelRevisionId, assetPlacement.modelRevisionId)))
    .innerJoin(modelRevision, and(eq(modelRevision.id, assetPlacement.modelRevisionId),
      eq(modelRevision.modelId, householdSetting.currentModelId), eq(modelRevision.status, "current")))
    .innerJoin(modelNode, and(eq(modelNode.revisionId, modelRevision.id),
      eq(modelNode.nodeId, assetPlacement.modelNodeId), eq(modelNode.kind, "room")))
    .innerJoin(mapped, and(eq(mapped.modelRevisionId, modelRevision.id), eq(mapped.modelNodeId, modelNode.nodeId),
      eq(mapped.kind, "room"), eq(mapped.needsReconciliation, false)))
    .innerJoin(location, and(eq(location.id, asset.locationId), eq(location.modelRevisionId, modelRevision.id),
      eq(location.kind, "room"), eq(location.needsReconciliation, false)))
    .innerJoin(assignedNode, and(eq(assignedNode.revisionId, modelRevision.id),
      eq(assignedNode.nodeId, location.modelNodeId), eq(assignedNode.kind, "room")))
    .innerJoin(assignedParent, eq(assignedParent.id, location.parentId))
    .innerJoin(mappedParent, eq(mappedParent.id, mapped.parentId))
    .where(and(inArray(asset.id, [...new Set(ids)]), isNull(asset.replacedByAssetId),
      inArray(asset.status, ["installed", "planned"]), eq(asset.isVirtual, false), ne(asset.category, "software"),
      ne(location.id, mapped.id), eq(assignedParent.needsReconciliation, false),
      eq(mappedParent.needsReconciliation, false))).all();
  for (const row of rows) {
    if (![row.x, row.y, row.z].every(Number.isFinite)) continue;
    const assignedPath = `${row.assignedParent} · ${row.assignedName}`;
    const mappedPath = `${row.mappedParent} · ${row.mappedName}`;
    if (assignedPath === mappedPath) continue;
    differences.set(row.assetId, {
      assetId: row.assetId, name: row.name, updatedAtMs: row.updatedAtMs, placementId: row.placementId,
      assignedId: row.assignedId, assignedPath, mappedId: row.mappedId, mappedPath,
    });
  }
  return differences;
}
