import "server-only";
import { addressSearch, addressLabel } from "./addressSearch";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetHaLink, haDevice, haEntity, haEntityState, haReview, location } from "@/db/schema";
import { matchesSearchTerms, normaliseSearchText, searchTerms } from "@/features/search/terms";
import { equipmentDirectoryLocationId } from "../equipmentHouse";
import { measurementDomains } from "@/domain/haReadings";
import { isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import { batteryReadingMetadata, entityDisplayName, readingMetadata, stateAttribute, type LinkableEntity } from "./registry";

export interface Reading {
  name: string;
  address: string;
  state: string | null;
  unit: string | null;
}
export type LinkedReading = Reading & { registryId: string };
type PreviewChoice = Pick<LinkableEntity, "registryId" | "domain" | "deviceClass" | "canonicalBattery" | "belongsToDevice" | "batteryConflict">;
export interface DeviceChoice {
  id: string;
  name: string;
  manufacturer: string | null;
  model: string | null;
  area: string | null;
  reasons: string[];
  readings: (Reading & { single?: PreviewChoice })[];
  matchedReading?: LinkableEntity;
  readingCount: number;
  controlCount: number;
  battery: Omit<Reading, "unit"> | null;
  otherEquipment: string[];
  reviewKey: string;
  role: "primary" | "status";
}
export interface DeviceChoices {
  equipment: string;
  location: string | null;
  devices: DeviceChoice[];
  hasMore: boolean;
}

export function linkTarget(tx: Db, assetId: string) {
  return tx.select({
    id: asset.id, name: asset.name, manufacturer: asset.manufacturer, model: asset.modelName,
    locationId: location.id, location: location.name, kind: location.kind,
  }).from(asset).leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .where(and(eq(asset.id, assetId), inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId))).get();
}

type Target = NonNullable<ReturnType<typeof linkTarget>>;
interface Candidate {
  id: string; name: string; areaId: string | null; area: string | null;
  manufacturer: string | null; model: string | null; identifiers: string | null; connections: string | null;
  canonicalBattery: string | null; sameRoom: number; sameProduct: number; sameName: number; associated: number;
}

const PAGE_SIZE = 12;
/** Only requested by the equipment card, alongside its normal control refresh. Commands, the
 * 3D inspector and XR clients don't need this payload. Avoid showing a second copy of a light
 * or switch already rendered as a control. */
export function linkedDeviceReadings(tx: Db, assetId: string): LinkedReading[] {
  return tx.select({
    registryId: haEntity.registryId,
    name: sql<string>`coalesce(${entityDisplayName()}, ${haEntity.entityId})`,
    address: haEntity.entityId, state: haEntityState.state, unit: readingMetadata().unitOfMeasurement,
  }).from(assetHaLink)
    .innerJoin(haDevice, eq(haDevice.deviceId, assetHaLink.haDeviceId))
    .innerJoin(haEntity, eq(haEntity.deviceId, haDevice.deviceId))
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId)))
    .where(and(eq(assetHaLink.assetId, assetId), inArray(assetHaLink.linkState, ["active", "renamed"]),
      isNull(haDevice.removedAtMs), isNull(haDevice.disabledBy), isNull(haEntity.removedAtMs),
      isNull(haEntity.hiddenBy), isNull(haEntity.disabledBy), inArray(haEntity.domain, measurementDomains),
      sql`coalesce(${haEntity.entityCategory}, '') <> 'config'`,
      sql`coalesce(${haReview.ignored},0)=0`))
    .orderBy(asc(haEntity.entityCategory), asc(haEntity.entityId)).all();
}

/** Rank by available evidence, never link by a name or model. Search the entire visible registry
 * before pagination. A reading can identify its device even before it has live telemetry. */
function candidates(tx: Db, target: Target, options: { page?: number; deviceId?: string },
  terms: string[], exact: ReturnType<typeof addressSearch>) {
  const name = sql`coalesce(nullif(trim(d.name_by_user),''),nullif(trim(d.name),''),d.device_id)`;
  const visible = sql`e.device_id=d.device_id AND e.removed_at_ms IS NULL AND e.hidden_by IS NULL AND e.disabled_by IS NULL`;
  const searchable = sql`${visible} AND NOT EXISTS (SELECT 1 FROM ha_review ir WHERE ir.kind='entity' AND ir.registry_id=e.registry_id AND ir.ignored=1)`;
  const filters = [
    sql`d.removed_at_ms IS NULL AND d.disabled_by IS NULL`,
    sql`NOT EXISTS (SELECT 1 FROM ha_review r WHERE r.kind='device' AND r.registry_id=d.device_id AND r.ignored=1)`,
    sql`NOT EXISTS (SELECT 1 FROM asset_ha_link l WHERE l.asset_id=${target.id} AND l.ha_device_id=d.device_id)`,
    sql`EXISTS (SELECT 1 FROM ha_entity e WHERE ${visible})`,
  ];
  if (options.deviceId !== undefined) filters.push(sql`d.device_id=${options.deviceId}`);
  else if (terms.length) {
    const device = sql`vh_search_text(concat_ws(' ',d.name_by_user,d.name,d.manufacturer,d.model,d.device_id,ar.name))`;
    const entity = sql`vh_search_text(concat_ws(' ',e.name,e.original_name,e.entity_id,e.domain,
      CASE WHEN json_valid(s.attributes_json) THEN json_extract(s.attributes_json,'$.friendly_name') END))`;
    filters.push(...terms.map(term => exact?.typed === term
      ? sql`EXISTS (SELECT 1 FROM ha_entity e WHERE ${searchable} AND e.registry_id=${exact.registryId})`
      : sql`(instr(${device},${term})>0 OR EXISTS (
      SELECT 1 FROM ha_entity e LEFT JOIN ha_entity_state s ON s.registry_id=e.registry_id AND s.entity_id=e.entity_id
      WHERE ${searchable} AND instr(${entity},${term})>0))`));
  }
  const maker = normaliseSearchText(target.manufacturer ?? "");
  const model = normaliseSearchText(target.model ?? "");
  return tx.all<Candidate>(sql`SELECT d.device_id id, ${name} name, d.manufacturer, d.model, ar.name area, ar.area_id areaId,
    d.identifiers_json identifiers, d.connections_json connections, d.canonical_battery_entity_id canonicalBattery,
    EXISTS (SELECT 1 FROM location_mapping m WHERE m.ha_kind='area' AND m.ha_id=ar.area_id AND m.source='confirmed'
      AND m.location_id=${target.kind === "room" || target.kind === "zone" ? target.locationId : null}) sameRoom,
    CASE WHEN vh_search_text(coalesce(d.manufacturer,''))=${maker || null}
      AND vh_search_text(coalesce(d.model,''))=${model || null} THEN 1 ELSE 0 END sameProduct,
    vh_search_text(${name})=${normaliseSearchText(target.name)} sameName,
    EXISTS (SELECT 1 FROM asset_ha_link l JOIN ha_entity e ON e.registry_id=l.ha_entity_registry_id
      WHERE l.asset_id=${target.id} AND l.link_state IN ('active','renamed') AND e.device_id=d.device_id) associated
    FROM ha_device d LEFT JOIN ha_area ar ON ar.area_id=d.area_id AND ar.removed_at_ms IS NULL
    WHERE ${sql.join(filters, sql` AND `)}
    ORDER BY associated DESC, (sameRoom + sameProduct + sameName) DESC, sameName DESC, sameRoom DESC,
      name COLLATE NOCASE, id LIMIT ${PAGE_SIZE + 1} OFFSET ${((options.page ?? 1) - 1) * PAGE_SIZE}`);
}

/** Batch the previews. Never send hardware identifiers, unrelated equipment IDs or raw attributes
 * to the browser. Review scope includes controls and links but deliberately excludes sensor values. */
export function equipmentDeviceChoices(tx: Db, target: Target, options: { query?: string; page?: number; deviceId?: string } = {}): DeviceChoices {
  const terms = [...new Set(searchTerms(options.query ?? ""))];
  const exact = options.deviceId === undefined ? addressSearch(tx, terms) : null;
  const matches = candidates(tx, target, options, terms, exact);
  const page = matches.slice(0, PAGE_SIZE);
  const result: DeviceChoices = { equipment: target.name, location: target.location, devices: [], hasMore: matches.length > PAGE_SIZE };
  if (!page.length) return result;
  const ids = page.map(d => d.id);
  const readings = tx.select({
    deviceId: haEntity.deviceId, registryId: haEntity.registryId, address: haEntity.entityId,
    domain: haEntity.domain, category: haEntity.entityCategory, platform: haEntity.platform, uniqueId: haEntity.uniqueId,
    name: entityDisplayName(), original: haEntity.originalName, friendly: stateAttribute("friendly_name"),
    ...batteryReadingMetadata(), ignored: haReview.ignored,
    state: haEntityState.state, snapshot: haEntity.liveState, restored: haEntity.liveRestored,
  }).from(haEntity)
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId)))
    .where(and(inArray(haEntity.deviceId, ids), isNull(haEntity.removedAtMs), isNull(haEntity.hiddenBy), isNull(haEntity.disabledBy)))
    .orderBy(asc(haEntity.entityCategory), asc(haEntity.entityId), asc(haEntity.registryId)).all();
  const links = tx.select({ id: assetHaLink.id, role: assetHaLink.role, registryId: assetHaLink.haEntityRegistryId })
    .from(assetHaLink).where(eq(assetHaLink.assetId, target.id)).orderBy(asc(assetHaLink.id)).all();
  const owners = tx.all<{ deviceId: string; assetId: string; name: string }>(sql`
    SELECT DISTINCT coalesce(l.ha_device_id,e.device_id) deviceId,a.id assetId,a.name
    FROM asset_ha_link l JOIN asset a ON a.id=l.asset_id LEFT JOIN ha_entity e ON e.registry_id=l.ha_entity_registry_id
    WHERE l.asset_id<>${target.id} AND l.link_state IN ('active','renamed')
      AND coalesce(l.ha_device_id,e.device_id) IN (${sql.join(ids.map(id => sql`${id}`),sql`,`)})
    ORDER BY a.name,a.id`);
  for (const candidate of page) {
    const { id, name, manufacturer, model, area } = candidate;
    const rows = readings.filter(r => r.deviceId === id && (r.domain === "light" || r.domain === "switch"
      || (!r.ignored && r.category !== "config" && measurementDomains.includes(r.domain))));
    const others = owners.filter(r => r.deviceId === id);
    const battery = rows.find(r => r.registryId === candidate.canonicalBattery && !r.ignored && isBatteryPercentage(r)
      && !links.some(l => l.role === "battery_level" || l.registryId === r.registryId));
    const scope = rows.map(r => [r.registryId, r.platform, r.uniqueId, r.domain, r.address, r.name,
      r.deviceClass, r.unitOfMeasurement, !!r.ignored, ...(r.batteryConflict ? [true] : [])]);
    const reviewKey = createHash("sha256").update(JSON.stringify([target, candidate, links, others, scope, battery?.registryId])).digest("hex");
    const reasons = [];
    if (exact) reasons.push(addressLabel(exact));
    if (candidate.associated) reasons.push("Already linked by a reading");
    if (candidate.sameName) reasons.push("Same name");
    if (candidate.sameRoom) reasons.push(target.kind === "room" ? "Same room" : "Same area");
    if (candidate.sameProduct) reasons.push("Same make and model");
    const preview = (r: typeof rows[number]) => ({
      name: r.name || r.address, address: r.address, state: r.state ?? (r.restored ? null : r.snapshot),
    });
    // Keep the search explanation separate from the review key. A match can sit well
    // beyond the preview limit. Ordinary device-name searches must not suggest a reading.
    const extra = terms.filter(term => !matchesSearchTerms([term], [name, manufacturer, model, area, id]));
    const hits = rows.filter(r => !r.ignored && (exact ? r.registryId === exact.registryId :
      extra.length > 0 && matchesSearchTerms(extra, [r.name, r.original, r.friendly, r.address, r.domain])));
    const hit = hits[0];
    const sample = hit ? [hit, ...rows.filter(r => r !== hit)] : rows;
    const single = (row: typeof rows[number]): PreviewChoice | undefined => {
      if (row.ignored || links.some(l => l.registryId === row.registryId)) return;
      return { registryId: row.registryId, domain: row.domain, deviceClass: row.deviceClass,
        ...(row.batteryConflict ? { batteryConflict: true } : {}),
        canonicalBattery: row.registryId === candidate.canonicalBattery, belongsToDevice: !!candidate.associated };
    };
    const match = hit && hits.length === 1 ? single(hit) : undefined;
    const matchedReading = hit && match ? {
      ...match, entityId: hit.address, name: hit.name || hit.address, unitOfMeasurement: hit.unitOfMeasurement,
      deviceName: name, areaName: area, state: preview(hit).state, linkedAssetName: null,
      ...(exact && exact.address !== exact.typed ? { previousAddress: exact.typed } : {}),
    } : undefined;
    result.devices.push({
      id, name, manufacturer, model, area, reasons, reviewKey,
      role: links.some(l => l.role === "primary") ? "status" : "primary",
      // Reuse the matched option so a previous address is always rechecked.
      matchedReading, readings: sample.slice(0, 4).map(r => ({ ...preview(r), unit: r.unitOfMeasurement,
        single: r.registryId === match?.registryId ? undefined : single(r) })),
      readingCount: rows.length, controlCount: rows.filter(r => r.domain === "light" || r.domain === "switch").length,
      battery: battery ? preview(battery) : null, otherEquipment: others.map(r => r.name),
    });
  }
  return result;
}
