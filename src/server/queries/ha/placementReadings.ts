import "server-only";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { assetHaLink, haDevice, haEntity, haEntityState, haReview } from "@/db/schema";
import { houseReadingDomains } from "@/domain/haReadings";
import type { PlacementLinkedEntity } from "@/house/model/types";
import { entityDisplayName, readingMetadata } from "./registry";

const roleOrder: Record<PlacementLinkedEntity["role"], number> = {
  primary: 0, status: 1, control: 2, power: 3, diagnostic: 4, other: 5, battery_level: 6,
};

/** Preserve explicit roles. A device-only marker needs a stable everyday state, even
 * when its first alphabetical entity is a diagnostic or an update button. */
function rank(link: PlacementLinkedEntity): number {
  if (link.source !== "device") return roleOrder[link.role];
  if (link.entityCategory === "diagnostic" || link.deviceClass === "signal_strength") return 15;
  if (link.deviceClass === "battery") return 14;
  const domain = link.entityId.split(".", 1)[0];
  if (domain === "sensor") {
    if (link.deviceClass === "energy") return 13;
    return link.deviceClass === "power" ? 11 : 10;
  }
  if (domain === "binary_sensor") return 9;
  return 8;
}

export function linkedEntitiesByAsset(db: Db, assetIds: readonly string[]): Map<string, PlacementLinkedEntity[]> {
  const out = new Map<string, PlacementLinkedEntity[]>();
  if (!assetIds.length) return out;
  const { deviceClass, unitOfMeasurement } = readingMetadata();
  const fields = {
    assetId: assetHaLink.assetId, role: assetHaLink.role, source: assetHaLink.linkKind,
    entityId: haEntity.entityId, registryId: haEntity.registryId, category: haEntity.entityCategory,
    name: entityDisplayName(), deviceClass, unit: unitOfMeasurement,
  };
  // HA often supplies class, display name and unit only on the current state. Never
  // borrow metadata from a different owner of the previous or re-used entity address.
  const current = and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId));
  const live = and(inArray(assetHaLink.assetId, [...assetIds]), inArray(assetHaLink.linkState, ["active", "renamed"]),
    isNull(haEntity.removedAtMs));
  const direct = db.select(fields).from(assetHaLink)
    .innerJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .leftJoin(haEntityState, current)
    .where(and(live, eq(assetHaLink.linkKind, "entity"))).all();
  const automatic = db.select(fields).from(assetHaLink)
    .innerJoin(haDevice, eq(haDevice.deviceId, assetHaLink.haDeviceId))
    .innerJoin(haEntity, eq(haEntity.deviceId, haDevice.deviceId))
    .leftJoin(haEntityState, current)
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId)))
    .where(and(live, eq(assetHaLink.linkKind, "device"), isNull(haDevice.removedAtMs), isNull(haDevice.disabledBy),
      isNull(haEntity.disabledBy), isNull(haEntity.hiddenBy), inArray(haEntity.domain, houseReadingDomains),
      sql`coalesce(${haEntity.entityCategory}, '') <> 'config'`, sql`coalesce(${haReview.ignored}, 0) = 0`)).all();

  const seen = new Set<string>();
  for (const { assetId, category, ...link } of [...direct, ...automatic]) {
    const key = `${assetId}\0${link.registryId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const links = out.get(assetId) ?? [];
    links.push(category ? { ...link, entityCategory: category } : link);
    out.set(assetId, links);
  }
  for (const links of out.values()) {
    links.sort((a, b) => rank(a) - rank(b) || a.entityId.localeCompare(b.entityId));
  }
  return out;
}
