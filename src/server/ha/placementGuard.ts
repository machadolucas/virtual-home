import "server-only";
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetPlacement, modelRevision } from "@/db/schema";

type Marker = Pick<typeof assetPlacement.$inferSelect, "id" | "assetId" | "modelNodeId" | "modelRevisionId" |
  "placementKind" | "posX" | "posY" | "posZ" | "rotYawDeg" | "updatedAtMs">;

/** A physical pick belongs to one member and one marker. A change to a different
 * marker or a new HA sample should never invalidate the selected control. */
export function placementRevision(accountId: string, fingerprint: string, p: Marker): string {
  return createHash("sha256").update(JSON.stringify([
    accountId, fingerprint, p.id, p.assetId, p.modelRevisionId, p.modelNodeId,
    p.placementKind, p.posX, p.posY, p.posZ, p.rotYawDeg, p.updatedAtMs,
  ])).digest("hex");
}

/** Called inside the queue write after replay handling. This is a freshness check.
 * Session, link identity and HA capabilities are checked independently. */
export function markerStillCurrent(db: Db, accountId: string, assetId: string, marker: { id: string; revision: string; fingerprint?: string }) {
  const row = db.select({ marker: assetPlacement, fingerprint: modelRevision.contentHash })
    .from(assetPlacement)
    .innerJoin(modelRevision, eq(modelRevision.id, assetPlacement.modelRevisionId))
    .innerJoin(asset, eq(asset.id, assetPlacement.assetId))
    .where(and(eq(assetPlacement.id, marker.id), eq(assetPlacement.assetId, assetId),
      eq(modelRevision.status, "current"), eq(assetPlacement.needsReconciliation, false),
      inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId), eq(asset.isVirtual, false))).get();
  return row && (marker.fingerprint === undefined || marker.fingerprint === row.fingerprint) &&
    row.marker.posX !== null && row.marker.posY !== null && row.marker.posZ !== null &&
    placementRevision(accountId, row.fingerprint, row.marker) === marker.revision;
}
