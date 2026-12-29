import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NEW_PROPERTY_TARGET, WHOLE_PROPERTY_LABEL, wholeProperty } from "@/domain/wholeProperty";
import type { Db } from "@/db/client";
import { asset, system, type DatePrecision } from "@/db/schema/assets";
import { location } from "@/db/schema/model";
import { equipmentDirectoryLocationId, equipmentHouseDestinations } from "@/server/queries/equipmentHouse";
import { mappedHouseLocations } from "@/server/queries/houseLocations";
import { equipmentModels, equipmentProductLabel } from "../assets/haProduct";

/**
 * A plan's or occurrence's target, resolved to something a person can read and click.
 *
 * Exactly one of asset / system / location is set on a plan (`ck_plan_one_target`), so this is a
 * three-way switch rather than a join soup.
 */
export interface TaskTarget {
  active: boolean;
  kind: "asset" | "system" | "location";
  id: string;
  name: string;
  /** Where it sits, e.g. `Kitchen · Ground floor`. `null` when the target has no place. */
  context: string | null;
  /** Short place label for a group of similar units. */
  placeName?: string;
  /** Saved product for an explicit same-model replacement on the task detail page. */
  savedProduct?: {
    manufacturer: string | null; modelName: string | null; productCode: string | null;
    review: { assetId: string; updatedAtMs: number };
  };
  /** The button is offered only for a verified destination; a room can stand in for an unplaced unit. */
  locateHref: string;
  locateLabel?: string;
  locatable: boolean;
}

export interface TargetRef {
  assetId: string | null;
  systemId: string | null;
  locationId: string | null;
}

interface LocationRow {
  id: string;
  name: string;
  kind: string;
  parentId: string | null;
  modelNodeId: string | null;
}

/** Location names from the row up to the property, e.g. `["Kitchen", "Ground floor"]`. */
function locationTrail(byId: Map<string, LocationRow>, startId: string): string[] {
  const trail: string[] = [];
  let cursor: string | null = startId;
  // Depth is capped at 8 by the location invariants; the counter guards a corrupt row anyway.
  for (let i = 0; cursor !== null && i < 8; i++) {
    const row: LocationRow | undefined = byId.get(cursor);
    if (!row) break;
    if (row.kind !== "property") trail.push(row.name);
    cursor = row.parentId;
  }
  return trail;
}

function equipmentPlace(byId: Map<string, LocationRow>, row: {
  locationId: string | null; assignedLocationId: string | null;
}): string {
  if (!row.locationId) return "";
  const place = byId.get(row.locationId);
  if (!place) return "";
  const trail = locationTrail(byId, place.id).join(" · ");
  if (row.assignedLocationId) return trail;
  return `${place.kind === "floor" ? "Map level only" : "Room from House"} · ${trail}`;
}

/**
 * Resolve many targets in a handful of queries rather than one per row — Today renders dozens of
 * rows and an N+1 here is the difference between instant and visibly slow.
 */
export function resolveTargets(db: Db, refs: readonly TargetRef[], options?: { replacement?: boolean }): Map<string, TaskTarget> {
  const assetIds = unique(refs.map((r) => r.assetId));
  const systemIds = unique(refs.map((r) => r.systemId));
  const locationIds = unique(refs.map((r) => r.locationId));

  const assets =
    assetIds.length === 0
      ? []
      : db
          .select({
            id: asset.id,
            name: asset.name,
            locationId: equipmentDirectoryLocationId,
            assignedLocationId: asset.locationId,
            manufacturer: asset.manufacturer,
            modelName: asset.modelName,
            productCode: asset.productCode,
            updatedAtMs: asset.updatedAtMs,
            status: asset.status,
          })
          .from(asset)
          .where(inArray(asset.id, assetIds))
          .all();

  const systems =
    systemIds.length === 0
      ? []
      : db
          .select({ id: system.id, name: system.name, kind: system.kind, status: system.status })
          .from(system)
          .where(inArray(system.id, systemIds))
          .all();

  const equipmentPlaces = equipmentHouseDestinations(db, assetIds);
  const targetPlaces = mappedHouseLocations(db, locationIds);

  // Every location in the tree: the table is tiny (tens of rows) and one read makes the trail
  // walk free for any number of targets.
  const locations = db
    .select({
      id: location.id,
      name: location.name,
      kind: location.kind,
      slug: location.slug,
      parentId: location.parentId,
      modelNodeId: location.modelNodeId,
    })
    .from(location)
    .all();
  const locationById = new Map<string, LocationRow>(locations.map((row) => [row.id, row]));

  const out = new Map<string, TaskTarget>();

  for (const row of assets) {
    const place = equipmentPlaces.get(row.id);
    const model = [row.manufacturer, row.modelName].filter((part) => part !== null).join(" ");
    out.set(`asset:${row.id}`, {
      active: row.status === "installed",
      ...(options?.replacement && { savedProduct: {
        manufacturer: row.manufacturer, modelName: row.modelName, productCode: row.productCode,
        review: { assetId: row.id, updatedAtMs: row.updatedAtMs },
      } }),
      kind: "asset",
      id: row.id,
      name: row.name,
      placeName: row.locationId ? locationById.get(row.locationId)?.name : undefined,
      context: [equipmentPlace(locationById, row), model, row.status === "removed" ? "removed" : null]
        .filter((part): part is string => part !== null && part.length > 0)
        .join(" · ") || null,
      locateHref: place?.href ?? "/house",
      locateLabel: place?.label,
      locatable: place !== undefined,
    });
  }

  for (const row of systems) {
    out.set(`system:${row.id}`, {
      active: row.status === "active",
      kind: "system",
      id: row.id,
      name: row.name,
      context: `${row.kind} system`,
      locateHref: "/house",
      // A system spans locations by definition, so there is no single thing to highlight.
      locatable: false,
    });
  }

  const property = wholeProperty(locations);
  for (const id of locationIds) {
    const row = locationById.get(id);
    if (!row) continue;
    const trail = locationTrail(locationById, id);
    const place = targetPlaces.get(id);
    const isWhole = typeof property === "object" && property.id === id;
    out.set(`location:${id}`, {
      active: true,
      kind: "location",
      id,
      name: isWhole ? WHOLE_PROPERTY_LABEL : row.name,
      context: isWhole && row.name !== WHOLE_PROPERTY_LABEL ? row.name : trail.slice(1).join(" · ") || null,
      locateHref: place?.href ?? "/house",
      locatable: place !== undefined,
    });
  }

  return out;
}

/** The key `resolveTargets` stores a ref under, or `null` when the ref names nothing. */
export function targetKey(ref: TargetRef): string | null {
  if (ref.assetId !== null) return `asset:${ref.assetId}`;
  if (ref.systemId !== null) return `system:${ref.systemId}`;
  if (ref.locationId !== null) return `location:${ref.locationId}`;
  return null;
}

export function targetOf(
  targets: Map<string, TaskTarget>,
  ref: TargetRef,
): TaskTarget | null {
  const key = targetKey(ref);
  return key === null ? null : (targets.get(key) ?? null);
}

function unique(values: readonly (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== null))];
}

export interface TargetOption {
  value: string;
  label: string;
  hint: string;
  installedOn?: string | null;
  installedOnPrecision?: DatePrecision | null;
  wholeProperty?: true;
}

/**
 * The picker searches locally, so it needs every eligible target from each category.
 */
export function listPlanTargets(db: Db, only?: TargetRef): TargetOption[] {
  const assets = only && !only.assetId ? [] : db
    .select({
      id: asset.id,
      name: asset.name,
      manufacturer: asset.manufacturer,
      modelName: asset.modelName,
      installedOn: asset.installedOn,
      installedOnPrecision: asset.installedOnPrecision,
      locationId: equipmentDirectoryLocationId,
      assignedLocationId: asset.locationId,
    })
    .from(asset)
    .where(and(eq(asset.status, "installed"), only?.assetId ? eq(asset.id, only.assetId) : undefined))
    .orderBy(asc(asset.name))
    .all();

  const systems = only && !only.systemId ? [] : db
    .select({ id: system.id, name: system.name, kind: system.kind })
    .from(system)
    .where(and(eq(system.status, "active"), only?.systemId ? eq(system.id, only.systemId) : undefined))
    .orderBy(asc(system.name))
    .all();

  const locations = db
    .select({
      id: location.id,
      name: location.name,
      kind: location.kind,
      slug: location.slug,
      parentId: location.parentId,
      modelNodeId: location.modelNodeId,
    })
    .from(location)
    .all();
  const locationById = new Map<string, LocationRow>(locations.map((row) => [row.id, row]));

  const out: TargetOption[] = [];
  const property = wholeProperty(locations);
  if (property !== "ambiguous" && (!only || (property !== "missing" && only.locationId === property.id))) {
    out.push({
      value: property === "missing" ? NEW_PROPERTY_TARGET : `location:${property.id}`,
      label: WHOLE_PROPERTY_LABEL, wholeProperty: true,
      hint: property !== "missing" && property.name !== WHOLE_PROPERTY_LABEL ? `Whole home and grounds · ${property.name}` : "Whole home and grounds",
    });
  }
  // Single-target checks run inside writes. Only the full picker needs searchable product details.
  const models = !only && assets.length ? equipmentModels(db, assets.map(row => row.id)) : undefined;
  for (const row of assets) {
    const product = models ? equipmentProductLabel(models.get(row.id)) : [row.manufacturer, row.modelName].filter(Boolean).join(" ");
    out.push({
      value: `asset:${row.id}`,
      label: row.name,
      installedOn: row.installedOn,
      installedOnPrecision: row.installedOnPrecision,
      hint: [equipmentPlace(locationById, row), product].filter(Boolean).join(" — "),
    });
  }
  for (const row of systems) {
    out.push({ value: `system:${row.id}`, label: row.name, hint: `${row.kind} system` });
  }
  for (const row of locations) {
    if (row.kind === "property" || (only && row.id !== only.locationId)) continue;
    out.push({
      value: `location:${row.id}`,
      label: row.name,
      hint: locationTrail(locationById, row.id).slice(1).join(" · ") || row.kind,
    });
  }
  return out;
}

/** `"asset:abc"` → a `TargetRef`. Returns `null` for anything malformed. */
export function parseTargetValue(value: string): TargetRef | null {
  const at = value.indexOf(":");
  if (at <= 0) return null;
  const kind = value.slice(0, at);
  const id = value.slice(at + 1);
  if (id.length === 0) return null;
  if (kind === "asset") return { assetId: id, systemId: null, locationId: null };
  if (kind === "system") return { assetId: null, systemId: id, locationId: null };
  if (kind === "location") return { assetId: null, systemId: null, locationId: id };
  return null;
}
