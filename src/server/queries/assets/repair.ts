import "server-only";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import type { HaLinkRole } from "@/db/schema/assets";
import type { RepairEvidence } from "@/features/assets/haLink";
import { searchTerms } from "@/features/search/terms";

export interface RepairSource {
  linkId: string; assetId: string; assetName: string; kind: "device" | "entity"; role: HaLinkRole;
  previousId: string | null; previousLabel: string; changedAt: number | null;
  deviceId: string | null; domain: string | null; deviceClass: string | null; unit: string | null;
  address: string | null; platform: string | null; uniqueId: string | null; entityRules: number;
}

export interface RepairOption {
  id: string; label: string; address: string; context: string; evidence: RepairEvidence;
  otherEquipment: string[]; reviewKey: string;
}
export type RepairChoices = { equipment: string; previousLabel: string; previousId: string | null; role: HaLinkRole;
  entityRules: number; options: RepairOption[]; hasMore: boolean };

export function missingRepairSource(tx: Db, assetId: string, linkId: string): RepairSource | undefined {
  return tx.get<RepairSource>(sql`SELECT l.id linkId, a.id assetId, a.name assetName, l.link_kind kind, l.role,
    coalesce(l.ha_entity_registry_id,l.ha_device_id) previousId, l.link_state_changed_at_ms changedAt,
    coalesce(l.entity_id_snapshot,d.name_by_user,d.name,l.ha_device_id,l.ha_entity_registry_id,'Previous entry') previousLabel,
    coalesce(l.ha_device_id,e.device_id) deviceId, e.domain, coalesce(e.device_class,e.original_device_class) deviceClass,
    e.unit_of_measurement unit, l.entity_id_snapshot address, l.platform_snapshot platform, l.unique_id_snapshot uniqueId,
    (SELECT count(*) FROM condition_rule r WHERE r.scope='entity' AND r.ha_entity_registry_id=l.ha_entity_registry_id) entityRules
    FROM asset_ha_link l JOIN asset a ON a.id=l.asset_id LEFT JOIN ha_entity e ON e.registry_id=l.ha_entity_registry_id
    LEFT JOIN ha_device d ON d.device_id=l.ha_device_id WHERE l.id=${linkId} AND a.id=${assetId}
    AND l.link_state='missing' AND a.status IN ('planned','installed')`);
}

/** Compare registry-supplied [namespace, value] pairs; a name or model never establishes identity. */
function sharedDeviceIdentifier(deviceId: string | null) {
  const shares = (field: "identifiers_json" | "connections_json") => {
    const column = sql.identifier(field);
    return sql`EXISTS (SELECT 1 FROM json_each(old.${column}) o JOIN json_each(d.${column}) n ON o.value=n.value
      WHERE o.type='array' AND json_array_length(o.value)=2 AND length(json_extract(o.value,'$[0]'))>0
      AND length(json_extract(o.value,'$[1]'))>0)`;
  };
  return sql`EXISTS (SELECT 1 FROM ha_device old WHERE old.device_id=${deviceId}
    AND (${shares("identifiers_json")} OR ${shares("connections_json")}))`;
}

/** On demand, and bounded. A search lets a member identify a replacement even without a suggested match. */
export function readRepairChoices(tx: Db, source: RepairSource, options: { query?: string; page?: number; selectedId?: string } = {}): RepairChoices {
  const isDevice = source.kind === "device";
  const identity = isDevice ? sql`d.device_id` : sql`e.registry_id`;
  const linkField = isDevice ? sql`l.ha_device_id` : sql`l.ha_entity_registry_id`;
  const terms = searchTerms(options.query ?? "");
  const eligible = isDevice ? sql`d.removed_at_ms IS NULL AND d.disabled_by IS NULL` : sql`e.removed_at_ms IS NULL
    AND e.disabled_by IS NULL AND e.hidden_by IS NULL AND d.removed_at_ms IS NULL AND d.disabled_by IS NULL`;
  const from = isDevice ? sql`ha_device d LEFT JOIN ha_area ar ON ar.area_id=d.area_id`
    : sql`ha_entity e LEFT JOIN ha_device d ON d.device_id=e.device_id LEFT JOIN ha_area ar ON ar.area_id=coalesce(e.area_id,d.area_id)
      LEFT JOIN ha_entity_state s ON s.registry_id=e.registry_id AND s.entity_id=e.entity_id`;
  const label = isDevice ? sql`coalesce(d.name_by_user,d.name,d.device_id)`
    : sql`coalesce(nullif(trim(e.name),''),nullif(trim(json_extract(s.attributes_json,'$.friendly_name')),''),nullif(trim(e.original_name),''),e.entity_id)`;
  const address = isDevice ? identity : sql`e.entity_id`;
  const context = isDevice ? sql`concat_ws(' · ',d.manufacturer,d.model,ar.name)`
    : sql`concat_ws(' · ',coalesce(d.name_by_user,d.name),ar.name,e.domain,coalesce(e.device_class,e.original_device_class),e.unit_of_measurement)`;
  const sharedIdentifier = sharedDeviceIdentifier(source.deviceId);
  const integrationMatch = sql`e.domain=${source.domain} AND e.platform=${source.platform} AND e.unique_id=${source.uniqueId}`;
  const addressMatch = sql`e.entity_id=${source.address}`;
  const deviceMatch = sql`e.device_id=${source.deviceId} AND e.domain=${source.domain}
    AND (${source.deviceClass} IS NULL OR coalesce(e.device_class,e.original_device_class)=${source.deviceClass})
    AND (${source.unit} IS NULL OR e.unit_of_measurement=${source.unit})`;
  const evidence = isDevice ? sql`CASE WHEN ${sharedIdentifier} THEN 0 ELSE 4 END`
    : sql`CASE WHEN ${integrationMatch} THEN 0 WHEN ${addressMatch} THEN 1 WHEN ${deviceMatch} THEN 2 ELSE 4 END`;
  const filters = [eligible, sql`NOT EXISTS (SELECT 1 FROM asset_ha_link l WHERE l.asset_id=${source.assetId}
    AND l.id<>${source.linkId} AND ${linkField}=${identity})`];
  if (options.selectedId !== undefined) filters.push(sql`${identity}=${options.selectedId}`);
  else if (terms.length) filters.push(...terms.map(term => sql`instr(vh_search_text(concat_ws(' ',${label},${address},${identity},${context})),${term})>0`));
  else filters.push(isDevice ? sharedIdentifier : sql`((${integrationMatch}) OR ${addressMatch} OR (${deviceMatch}))`);
  const size = 15;
  const rows = tx.all<{ id: string; label: string; address: string; context: string; priority: number }>(sql`
    SELECT ${identity} id,${label} label,${address} address,${context} context,${evidence} priority FROM ${from}
    WHERE ${sql.join(filters, sql` AND `)} ORDER BY priority, label COLLATE NOCASE, id LIMIT ${size + 1} OFFSET ${((options.page ?? 1)-1)*size}`);
  const page = rows.slice(0, size);
  const related = page.length ? tx.all<{ id: string; assetId: string; name: string }>(sql`SELECT DISTINCT ${linkField} id,a.id assetId,a.name
    FROM asset_ha_link l JOIN asset a ON a.id=l.asset_id WHERE l.asset_id<>${source.assetId} AND l.link_state IN ('active','renamed')
    AND ${linkField} IN (${sql.join(page.map(entry => sql`${entry.id}`), sql`,`)}) ORDER BY a.name,a.id`) : [];
  return { equipment: source.assetName, previousId: source.previousId, previousLabel: source.previousLabel, role: source.role,
    entityRules: source.entityRules, hasMore: rows.length > size, options: page.map(row => {
      const others = related.filter(other => other.id === row.id);
      const evidence: RepairEvidence = row.priority === 0 ? (isDevice ? "identifier" : "integration")
        : row.priority === 1 ? "address" : row.priority === 2 ? "device" : "search";
      // Reject a review that predates a new missing episode, changed match, target move or an additional equipment association.
      const reviewKey = createHash("sha256").update(JSON.stringify([source, row, others])).digest("hex");
      return { id: row.id, label: row.label, address: row.address, context: row.context, evidence, otherEquipment: others.map(other => other.name), reviewKey };
    }) };
}
