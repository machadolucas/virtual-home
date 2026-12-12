import "server-only";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";

/** A full address identifies a search result, never permission to bind it.
 * A retired or ambiguous address must not match another device by prefix. */
export function addressSearch(db: Db, terms: string[]) {
  const typed = terms.find(term => /^[a-z_]+\.[a-z0-9_]+$/.test(term));
  if (!typed) return null;
  const current = db.get<{ registryId: string; removed: number | null }>(sql`
    SELECT registry_id registryId, removed_at_ms removed FROM ha_entity
    WHERE entity_id=${typed} ORDER BY removed_at_ms IS NULL DESC LIMIT 1`);
  if (current) return { typed, address: typed, registryId: current.removed === null ? current.registryId : null };
  // Look at both ends. A recycled address may appear only as the destination.
  const history = db.all<{ registryId: string; address: string; removed: number | null }>(sql`
    SELECT DISTINCT e.registry_id registryId,e.entity_id address,e.removed_at_ms removed
    FROM ha_entity_rename r JOIN ha_entity e ON e.registry_id=r.registry_id
    WHERE r.old_entity_id=${typed} OR r.new_entity_id=${typed} LIMIT 2`);
  if (!history.length) return null;
  const only = history[0]!;
  if (history.length !== 1 || only.removed !== null) return { typed, address: typed, registryId: null };
  return { typed, address: only.address, registryId: only.registryId };
}

export function addressLabel(match: NonNullable<ReturnType<typeof addressSearch>>) {
  return match.typed === match.address ? match.address : `${match.address} · Previously ${match.typed}`;
}
