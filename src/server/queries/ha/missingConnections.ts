import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { appAlert, assetHaLink, haDevice } from "@/db/schema";
import type { importTargets } from "./importReview";

/** Only read the original connections here. Candidate lookups run when the user asks to review. */
export function missingConnections(tx: Db, assets: ReturnType<typeof importTargets>) {
  const units = assets.filter(unit => unit.missingCount);
  if (!units.length) return [];
  const rows = tx.select({
    assetId: assetHaLink.assetId, id: assetHaLink.id, kind: assetHaLink.linkKind, role: assetHaLink.role,
    previous: sql<string>`coalesce(${assetHaLink.entityIdSnapshot}, ${haDevice.nameByUser}, ${haDevice.name},
      ${assetHaLink.haDeviceId}, ${assetHaLink.haEntityRegistryId}, 'Previous entry')`,
    alertId: appAlert.id,
  }).from(assetHaLink)
    .leftJoin(haDevice, eq(haDevice.deviceId, assetHaLink.haDeviceId))
    .leftJoin(appAlert, and(eq(appAlert.kind, "ha_link_missing"), isNull(appAlert.resolvedAtMs),
      eq(appAlert.dedupeKey, sql`'ha_link_missing:' || ${assetHaLink.id}`)))
    .where(eq(assetHaLink.linkState, "missing"))
    .orderBy(asc(assetHaLink.role), asc(assetHaLink.id)).all();
  const byAsset = Map.groupBy(rows, row => row.assetId);
  return units.flatMap(({ value, label, hint }) => {
    const links = byAsset.get(value);
    return links ? [{ value, label, hint, links }] : [];
  });
}
