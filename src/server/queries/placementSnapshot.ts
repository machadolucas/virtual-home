import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { readTx, type Db } from "@/db/client";
import { placementRevision } from "@/server/ha/placementGuard";
import { asset, assetPlacement, modelRevision, type MountKind } from "@/db/schema";
import { roomAt } from "@/house/model/manifestIndex";
import { DEFAULT_SOLAR_PANEL_CONFIG, solarPanelConfigFromJson } from "@/house/model/solarPanel";
import { DEFAULT_WOOD_STORAGE_SIZE, equipmentSizeFromJson } from "@/house/model/equipmentSize";
import type { Placement, PlacementMount } from "@/house/model/types";
import { manifestIndexOf, type CurrentPackage } from "@/server/house-model/package";
import { linkedEntitiesByAsset } from "./ha/placementReadings";
import { placementLightProfiles } from "./ha/placementLightProfiles";

const mm = (v: number): number => Math.round(v * 1000) / 1000;

/**
 * A placement as this endpoint answers it: the workspace's `Placement` plus the stored mount
 * columns for callers that still read the row-shaped fields directly.
 */
export type PersistedPlacement = Placement & {
  placementRevision?: string;
  mountKind: MountKind;
  mountSurfaceId: string | null;
  mountHeightM: number | null;
  mountOffsetM: number | null;
};

/** The stored mount as the workspace's union, which now names all four kinds. */
export function clientMount(
  kind: MountKind,
  surfaceId: string | null,
  height: number,
  offset: number | null,
): PlacementMount {
  if (kind === "wall" && surfaceId !== null)
    return { kind: "wall", surfaceId, height, offset: offset ?? 0 };
  if (kind === "ceiling" && surfaceId !== null)
    return { kind: "ceiling", surfaceId, height, offset: offset ?? 0 };
  if (kind === "free") return { kind: "free", height, ...(surfaceId ? { surfaceId } : {}) };
  return { kind: "floor", height };
}

export function placementRevisions(db: Db, pkg: CurrentPackage) {
  const revisions = db
    .select({ id: modelRevision.id, fingerprint: modelRevision.contentHash, status: modelRevision.status })
    .from(modelRevision)
    .where(eq(modelRevision.modelId, pkg.modelId))
    .all();
  const currentRevisionId = revisions.find((row) => row.status === "current" && row.fingerprint === pkg.fingerprint)?.id;
  const revisionIds = revisions.map(row => row.id);
  return { currentRevisionId, revisionIds };
}

/** The workspace poll and the placements endpoint must describe exactly the same data.
 * Hash the ordered viewer payload, including effective HA labels, roles and units.
 * Values, ages and sync timestamps change continuously and belong to the state stream.
 * Read related tables in one deferred snapshot, then hash outside the transaction. */
export function placementSnapshot(db: Db, pkg: CurrentPackage, accountId: string) {
  const snapshot = readTx(db, tx => readPlacements(tx, pkg, accountId));
  const scope = { accountId, modelId: pkg.modelId, fingerprint: pkg.fingerprint };
  const placementsRevision = createHash("sha256").update(JSON.stringify([scope, snapshot])).digest("hex");
  return { ...scope, placementsRevision, ...snapshot };
}

function readPlacements(db: Db, pkg: CurrentPackage, accountId: string) {
  const { currentRevisionId, revisionIds } = placementRevisions(db, pkg);
  if (!revisionIds.length) return { placements: [], stale: [] };
  const modelId = pkg.modelId;
  const index = manifestIndexOf(pkg);
  const rows = db
    .select({
      id: assetPlacement.id,
      assetId: assetPlacement.assetId,
      modelNodeId: assetPlacement.modelNodeId,
      modelRevisionId: assetPlacement.modelRevisionId,
      updatedAtMs: assetPlacement.updatedAtMs,
      posX: assetPlacement.posX,
      posY: assetPlacement.posY,
      posZ: assetPlacement.posZ,
      rotYawDeg: assetPlacement.rotYawDeg,
      lightAimYawDeg: assetPlacement.lightAimYawDeg,
      lightAimPitchDeg: assetPlacement.lightAimPitchDeg,
      ledLengthM: assetPlacement.ledLengthM,
      detectionRangeM: assetPlacement.detectionRangeM,
      treeHeightM: assetPlacement.treeHeightM,
      equipmentDimensionsJson: assetPlacement.equipmentDimensionsJson,
      placementKind: assetPlacement.placementKind,
      mountKind: assetPlacement.mountKind,
      mountSurfaceId: assetPlacement.mountSurfaceId,
      mountHeightM: assetPlacement.mountHeightM,
      mountOffsetM: assetPlacement.mountOffsetM,
      locationNote: assetPlacement.locationNote,
      symbol: assetPlacement.symbol,
      solarPanelJson: assetPlacement.solarPanelJson,
      photoAttachmentId: assetPlacement.photoAttachmentId,
      needsReconciliation: assetPlacement.needsReconciliation,
      name: asset.name,
      modelName: asset.modelName,
      // Read-only, for the view's symbol inference — a wall-mounted sensor and a wall lamp are
      // different silhouettes, and the category is what tells them apart.
      category: asset.category,
    })
    .from(assetPlacement)
    .innerJoin(asset, eq(asset.id, assetPlacement.assetId))
    .where(and(
      inArray(assetPlacement.modelRevisionId, revisionIds),
      eq(asset.isVirtual, false),
      inArray(asset.status, ["planned", "installed"]),
      isNull(asset.replacedByAssetId),
    ))
    .orderBy(asc(assetPlacement.id))
    .all();

  const linkedEntities = linkedEntitiesByAsset(db, [...new Set(rows.map((row) => row.assetId))]);
  const lightProfiles = placementLightProfiles(db, linkedEntities);
  const placements: PersistedPlacement[] = [];
  const stale: string[] = [];

  for (const row of rows) {
    if (row.posX === null || row.posY === null || row.posZ === null) {
      // A placement without coordinates is a location-only record; it has nothing to draw.
      continue;
    }
    const resolved = resolveNode(index, row.modelNodeId, row.posX, row.posZ);
    if (!resolved) {
      // The package no longer knows this node: reported, never guessed at.
      stale.push(row.id);
      continue;
    }
    const roomElevation = resolved.roomId
      ? (index.rooms.get(resolved.roomId)?.floorElevation ?? 0)
      : (index.floors.get(resolved.floorId)?.elevation ?? 0);
    // A row written before the mount columns existed has no stored height; deriving it from the
    // resolved room's own floor elevation is what the endpoint always did, so old rows keep
    // answering the same numbers.
    const height = row.mountHeightM ?? mm(row.posY - roomElevation);
    placements.push({
      id: row.id,
      modelId,
      equipmentId: row.assetId,
      name: row.name,
      placementKind: row.placementKind,
      placementRevision: placementRevision(accountId, pkg.fingerprint, row),
      isCurrentPlacement: row.modelRevisionId === currentRevisionId && !row.needsReconciliation,
      modelName: row.modelName,
      position: [mm(row.posX), mm(row.posY), mm(row.posZ)],
      rotationYDeg: row.rotYawDeg ?? 0,
      mount: clientMount(row.mountKind, row.mountSurfaceId, height, row.mountOffsetM),
      floorId: resolved.floorId,
      roomId: resolved.roomId,
      surfaceId: row.mountSurfaceId,
      locationNote: row.locationNote ?? "",
      photoId: row.photoAttachmentId,
      lightAim:
        row.lightAimYawDeg != null && row.lightAimPitchDeg != null
          ? { yawDeg: row.lightAimYawDeg, pitchDeg: row.lightAimPitchDeg }
          : null,
      ledLengthM: row.ledLengthM,
      detectionRangeM: row.detectionRangeM,
      treeHeightM: row.treeHeightM,
      equipmentSize:
        row.symbol === "outdoor_wood_storage"
          ? equipmentSizeFromJson(row.equipmentDimensionsJson) ?? { ...DEFAULT_WOOD_STORAGE_SIZE }
          : null,
      entityId: linkedEntities.get(row.assetId)?.[0]?.entityId ?? null,
      linkedEntities: linkedEntities.get(row.assetId) ?? [],
      lightProfile: lightProfiles.get(row.assetId),
      symbol: row.symbol,
      solarPanel:
        row.symbol === "solar_panel"
          ? solarPanelConfigFromJson(row.solarPanelJson) ?? { ...DEFAULT_SOLAR_PANEL_CONFIG }
          : null,
      category: row.category,
      mountKind: row.mountKind,
      mountSurfaceId: row.mountSurfaceId,
      mountHeightM: height,
      mountOffsetM: row.mountOffsetM,
    });
  }

  return { placements, stale };
}

/**
 * `model_node_id` is the room the placement belongs to, or the floor when the point fell outside
 * every room's footprint. Anything else is a node this package no longer knows.
 */
function resolveNode(
  index: ReturnType<typeof manifestIndexOf>,
  nodeId: string,
  x: number,
  z: number,
): { floorId: string; roomId: string | null } | null {
  const room = index.rooms.get(nodeId);
  if (room) return { floorId: room.floorId, roomId: room.id };
  const floor = index.floors.get(nodeId);
  if (floor) return { floorId: floor.id, roomId: roomAt(index, floor.id, x, z) };
  return null;
}
