import "server-only";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import type { EquipmentSearchNames } from "@/features/assets/searchNames";

/** Search clues only. Never infer a connection or offer commands for an old address. */
export function equipmentSearchNames(db: Db, includeAddresses: boolean) {
  const names = new Map<string, EquipmentSearchNames>();
  function add(id: string, key: keyof EquipmentSearchNames, text: string) {
    const entry = names.get(id) ?? { previous: [], addresses: [], formerAddresses: [] };
    if (!names.has(id)) names.set(id, entry);
    const values: string[] = entry[key];
    if (!values.includes(text)) values.push(text);
  }

  // Read only the previous title, never notes or the rest of the audit record.
  for (const row of db.all<{ id: string; title: string }>(sql`
    WITH edits AS (
      SELECT entity_id id, CASE WHEN json_valid(changes_json) THEN changes_json END data, at_ms
      FROM audit_log WHERE entity_table='asset' AND action='updated'
    )
    SELECT e.id, json_extract(e.data,'$.name[0]') title FROM edits e JOIN asset a ON a.id=e.id
    WHERE json_type(e.data,'$.name[0]')='text' AND json_type(e.data,'$.name[1]')='text'
      AND length(trim(json_extract(e.data,'$.name[0]'))) BETWEEN 1 AND 200
      AND json_extract(e.data,'$.name[0]')<>a.name
    ORDER BY e.at_ms DESC`)) add(row.id, "previous", row.title);
  if (!includeAddresses) return names;

  // If a former ID has had multiple owners or was reassigned, only the current owner can match it.
  for (const row of db.all<{ id: string; address: string; former: string | null }>(sql`
    WITH history AS (
      SELECT old_entity_id address, registry_id FROM ha_entity_rename
      UNION ALL SELECT new_entity_id, registry_id FROM ha_entity_rename
    ), old AS (
      SELECT address, min(registry_id) owner FROM history
      GROUP BY address HAVING count(DISTINCT registry_id)=1
    )
    SELECT l.asset_id id, e.entity_id address, old.address former
    FROM asset_ha_link l JOIN ha_entity e ON e.registry_id=l.ha_entity_registry_id
    LEFT JOIN old ON old.owner=e.registry_id AND NOT EXISTS (
      SELECT 1 FROM ha_entity seen WHERE seen.entity_id=old.address)
    WHERE l.link_state IN ('active','renamed') AND e.removed_at_ms IS NULL`)) {
    add(row.id, "addresses", row.address);
    if (row.former) add(row.id, "formerAddresses", row.former);
  }
  return names;
}
