import "server-only";
import { addressSearch, addressLabel } from "../ha/addressSearch";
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
  otherEquipment: string[]; reviewKey: string; suggested?: true;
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
    AND l.link_state='missing' AND a.status IN ('planned','installed') AND a.replaced_by_asset_id IS NULL`);
}

/** A sole visible reading can still be ambiguous. A second missing link on this meter,
 * shared hardware, a reused address or a dependent rule always needs an explicit choice.
 * Run this only for an unfiltered single candidate, including on confirmation. */
function safeToSuggest(tx: Db, source: RepairSource, target: { id: string; address: string }) {
  if (!source.deviceId || !source.previousId || !source.address || source.previousId === source.address
    || target.id === target.address || source.entityRules) return false;
  return !!tx.get(sql`SELECT 1 FROM ha_entity old JOIN ha_device d ON d.device_id=old.device_id
    JOIN asset a ON a.id=${source.assetId} AND a.is_virtual=0
    WHERE old.registry_id=${source.previousId} AND old.removed_at_ms IS NOT NULL AND old.registry_id<>old.entity_id
    AND d.disabled_by IS NULL AND d.removed_at_ms IS NULL AND d.entry_type IS NULL
    AND NOT EXISTS (SELECT 1 FROM ha_entity reused WHERE reused.removed_at_ms IS NULL AND reused.entity_id=${source.address})
    AND NOT EXISTS (SELECT 1 FROM ha_review r WHERE r.ignored=1 AND
      ((r.kind='device' AND r.registry_id=d.device_id) OR (r.kind='entity' AND r.registry_id=${target.id})))
    AND NOT EXISTS (SELECT 1 FROM asset_ha_link other LEFT JOIN ha_entity peer ON peer.registry_id=other.ha_entity_registry_id
      WHERE other.id<>${source.linkId} AND other.link_state IN ('active','renamed','missing')
        AND coalesce(other.ha_device_id,peer.device_id)=d.device_id
        AND (other.asset_id<>${source.assetId} OR (other.role=${source.role} AND other.link_state='missing')))
    AND NOT EXISTS (SELECT 1 FROM condition_rule r WHERE r.ha_entity_registry_id IN (old.registry_id,${target.id})
      OR (r.enabled=1 AND (r.asset_id=${source.assetId} OR (r.scope='all_batteries' AND ${source.role}='battery_level'))))
    AND NOT EXISTS (SELECT 1 FROM condition_episode ep WHERE ep.closed_at_ms IS NULL
      AND (ep.asset_id=${source.assetId} OR ep.ha_entity_registry_id IN (old.registry_id,${target.id})))`);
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
  const exact = options.selectedId === undefined ? addressSearch(tx, terms) : null;
  const eligible = isDevice ? sql`d.removed_at_ms IS NULL AND d.disabled_by IS NULL` : sql`e.removed_at_ms IS NULL
    AND e.disabled_by IS NULL AND e.hidden_by IS NULL AND d.removed_at_ms IS NULL AND d.disabled_by IS NULL`;
  const from = isDevice ? sql`ha_device d LEFT JOIN ha_area ar ON ar.area_id=d.area_id`
    : sql`ha_entity e LEFT JOIN ha_device d ON d.device_id=e.device_id LEFT JOIN ha_area ar ON ar.area_id=coalesce(e.area_id,d.area_id)
      LEFT JOIN ha_entity_state s ON s.registry_id=e.registry_id AND s.entity_id=e.entity_id`;
  // HA commonly supplies these only on the state, not in the registry. Never use a state
  // attached to the old address or to a different registry entry.
  const attribute = (name: string) => sql`CASE WHEN json_valid(s.attributes_json) THEN nullif(trim(json_extract(s.attributes_json,${"$." + name})), '') END`;
  const deviceClass = sql`coalesce(e.device_class,e.original_device_class,${attribute("device_class")})`;
  const unit = sql`coalesce(e.unit_of_measurement,${attribute("unit_of_measurement")})`;
  const label = isDevice ? sql`coalesce(d.name_by_user,d.name,d.device_id)`
    : sql`coalesce(nullif(trim(e.name),''),${attribute("friendly_name")},nullif(trim(e.original_name),''),e.entity_id)`;
  const address = isDevice ? identity : sql`e.entity_id`;
  const context = isDevice ? sql`concat_ws(' · ',d.manufacturer,d.model,ar.name)`
    : sql`concat_ws(' · ',coalesce(d.name_by_user,d.name),ar.name,e.domain,${deviceClass},${unit})`;
  const sharedIdentifier = sharedDeviceIdentifier(source.deviceId);
  const integrationMatch = sql`e.domain=${source.domain} AND e.platform=${source.platform} AND e.unique_id=${source.uniqueId}`;
  const addressMatch = sql`e.entity_id=${source.address}`;
  const deviceMatch = sql`e.device_id=${source.deviceId} AND e.domain=${source.domain}
    AND (${source.deviceClass} IS NULL OR ${deviceClass}=${source.deviceClass})
    AND (${source.unit} IS NULL OR ${unit}=${source.unit})`;
  const watts = sql`${unit} IN ('mW','W','kW','MW','GW')`;
  // As in batteryReadingMetadata, a cached registry percentage must not mask
  // a new class or unit reported at the same address.
  const battery = sql`e.domain='sensor' AND ${deviceClass}='battery' AND ${unit}='%'
    AND coalesce(${attribute("device_class")},'battery')='battery'
    AND coalesce(${attribute("unit_of_measurement")},'%')='%'`;
  const power = sql`e.domain='sensor' AND ${deviceClass}='power' AND ${watts}`;
  const reading = source.role === "battery_level" ? battery : source.role === "power" ? power : sql`0`;
  // Include non-display identifiers in the review digest without returning them to the client.
  const identityDetails = isDevice ? sql`json_array(d.identifiers_json,d.connections_json)`
    : sql`json_array(e.device_id,e.platform,e.unique_id,d.identifiers_json,d.connections_json)`;
  const evidence = isDevice ? sql`CASE WHEN ${sharedIdentifier} THEN 0 ELSE 4 END`
    : sql`CASE WHEN ${integrationMatch} THEN 0 WHEN ${addressMatch} THEN 1 WHEN (${deviceMatch}) AND (${reading}) THEN 2 WHEN ${deviceMatch} THEN 3 ELSE 4 END`;
  const filters = [eligible, sql`NOT EXISTS (SELECT 1 FROM asset_ha_link l WHERE l.asset_id=${source.assetId}
    AND l.id<>${source.linkId} AND ${linkField}=${identity})`];
  if (!isDevice && source.role === "battery_level") filters.push(battery);
  if (!isDevice && source.role === "power") {
    // A cumulative energy meter is never instantaneous power. Keep switches and unclassified
    // power sensors available for manual review, including when revalidating the selected ID.
    filters.push(sql`(e.domain='switch' OR (e.domain='sensor'
      AND (${deviceClass} IS NULL OR ${deviceClass}='power') AND (${unit} IS NULL OR ${watts})
      AND coalesce(${attribute("device_class")},'power')='power'
      AND (${attribute("unit_of_measurement")} IS NULL OR ${attribute("unit_of_measurement")}=${unit})))`);
  }
  if (options.selectedId !== undefined) filters.push(sql`${identity}=${options.selectedId}`);
  else if (terms.length) filters.push(...terms.map(term => {
    if (exact?.typed !== term) return sql`instr(vh_search_text(concat_ws(' ',${label},${address},${identity},${context})),${term})>0`;
    return isDevice ? sql`EXISTS (SELECT 1 FROM ha_entity r WHERE r.registry_id=${exact.registryId}
      AND r.device_id=d.device_id AND r.removed_at_ms IS NULL AND r.disabled_by IS NULL AND r.hidden_by IS NULL)`
      : sql`e.registry_id=${exact.registryId}`;
  }));
  else filters.push(isDevice ? sharedIdentifier : sql`((${integrationMatch}) OR ${addressMatch} OR (${deviceMatch}))`);
  const size = 15;
  const rows = tx.all<{ id: string; label: string; address: string; context: string; priority: number }>(sql`
    SELECT ${identity} id,${label} label,${address} address,${context} context,${evidence} priority,${identityDetails} identityDetails FROM ${from}
    WHERE ${sql.join(filters, sql` AND `)} ORDER BY priority, label COLLATE NOCASE, id LIMIT ${size + 1} OFFSET ${((options.page ?? 1)-1)*size}`);
  const page = rows.slice(0, size);
  // A sibling reading or whole-device owner also shares this hardware.
  const hardware = sql`coalesce(l.ha_device_id,peer.device_id)`;
  const relatedId = isDevice ? hardware : sql`candidate.registry_id`;
  const candidates = isDevice ? sql`` : sql`JOIN ha_entity candidate
    ON candidate.registry_id=l.ha_entity_registry_id OR candidate.device_id=${hardware}`;
  const related = page.length ? tx.all<{ id: string; assetId: string; name: string }>(sql`SELECT DISTINCT ${relatedId} id,a.id assetId,a.name
    FROM asset_ha_link l JOIN asset a ON a.id=l.asset_id LEFT JOIN ha_entity peer ON peer.registry_id=l.ha_entity_registry_id
    ${candidates} WHERE l.asset_id<>${source.assetId} AND l.link_state IN ('active','renamed')
    AND ${relatedId} IN (${sql.join(page.map(entry => sql`${entry.id}`), sql`,`)}) ORDER BY a.name,a.id`) : [];
  return { equipment: source.assetName, previousId: source.previousId, previousLabel: source.previousLabel, role: source.role,
    entityRules: source.entityRules, hasMore: rows.length > size, options: page.map(row => {
      const others = related.filter(other => other.id === row.id);
      const evidence: RepairEvidence = row.priority === 0 ? (isDevice ? "identifier" : "integration")
        : row.priority === 1 ? "address" : row.priority === 2 ? "reading" : row.priority === 3 ? "device" : "search";
      const suggested = evidence === "reading" && !others.length && options.selectedId === undefined &&
        !options.query && (options.page ?? 1) === 1 && rows.length === 1 && safeToSuggest(tx, source, row);
      // Bind the mode so a stale suggestion cannot be replayed as an explicit search choice.
      const reviewKey = createHash("sha256").update(JSON.stringify([source, row, others, suggested])).digest("hex");
      return { id: row.id, label: row.label, address: row.address,
        context: exact && (isDevice || exact.typed !== exact.address) ? [addressLabel(exact), row.context].filter(Boolean).join(" · ") : row.context,
        evidence, otherEquipment: others.map(other => other.name), reviewKey, ...(suggested && { suggested: true as const }) };
    }) };
}
