import "server-only";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { measurementDomains } from "@/domain/haReadings";
import type { EquipmentSearchNames } from "@/features/assets/searchNames";

/** Search clues only. Never infer a connection or offer commands for an old address. */
export function equipmentSearchNames(db: Db, includeAddresses: boolean) {
  const names = new Map<string, EquipmentSearchNames>();
  function add(id: string, key: keyof EquipmentSearchNames, text: string) {
    const entry = names.get(id) ?? {
      previous: [], addresses: [], formerAddresses: [], deviceReadings: [], formerDeviceReadings: [],
    };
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
  // Whole-device results follow linkedDeviceReadings in Connections. Keep explicit links
  // separate so a reading linked both ways on one unit gets the explicit label only.
  for (const row of db.all<{ id: string; address: string; former: string | null; viaDevice: number }>(sql`
    WITH history AS (
      SELECT old_entity_id address, registry_id FROM ha_entity_rename
      UNION ALL SELECT new_entity_id, registry_id FROM ha_entity_rename
    ), old AS (
      SELECT address, min(registry_id) owner FROM history
      GROUP BY address HAVING count(DISTINCT registry_id)=1
    ), linked AS (
      SELECT l.asset_id id, e.registry_id, e.entity_id address, 0 viaDevice
      FROM asset_ha_link l JOIN ha_entity e ON e.registry_id=l.ha_entity_registry_id
      WHERE l.link_state IN ('active','renamed') AND e.removed_at_ms IS NULL
      UNION ALL
      SELECT l.asset_id, e.registry_id, e.entity_id, 1
      FROM asset_ha_link l JOIN ha_device d ON d.device_id=l.ha_device_id
      JOIN ha_entity e ON e.device_id=d.device_id
      WHERE l.link_state IN ('active','renamed') AND d.removed_at_ms IS NULL AND d.disabled_by IS NULL
        AND e.removed_at_ms IS NULL AND e.hidden_by IS NULL AND e.disabled_by IS NULL
        AND coalesce(e.entity_category,'') <> 'config'
        AND e.domain IN (${sql.join(measurementDomains.map(domain => sql`${domain}`), sql`,`)})
        AND NOT EXISTS (SELECT 1 FROM ha_review r WHERE r.kind='entity' AND r.registry_id=e.registry_id AND r.ignored=1)
        AND NOT EXISTS (SELECT 1 FROM asset_ha_link direct WHERE direct.asset_id=l.asset_id
          AND direct.ha_entity_registry_id=e.registry_id AND direct.link_state IN ('active','renamed'))
    )
    SELECT linked.id, linked.address, linked.viaDevice, old.address former
    FROM linked LEFT JOIN old ON old.owner=linked.registry_id AND NOT EXISTS (
      SELECT 1 FROM ha_entity seen WHERE seen.entity_id=old.address)`)) {
    add(row.id, row.viaDevice ? "deviceReadings" : "addresses", row.address);
    if (row.former) add(row.id, row.viaDevice ? "formerDeviceReadings" : "formerAddresses", row.former);
  }
  return names;
}
