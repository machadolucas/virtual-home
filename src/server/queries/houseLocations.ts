import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { householdSetting, location, modelNode, modelRevision, type LocationKind } from "@/db/schema";

type PlaceSelection = { kind: "room" | "floor" | "building" | "element"; id: string };
type MappedPlace = { selection: PlaceSelection; href: string };

export function installedMapMatches(db: Db, pkg: { modelId: string; fingerprint: string }): boolean {
  const current = db.select({ id: modelRevision.id }).from(householdSetting)
    .innerJoin(modelRevision, eq(modelRevision.id, householdSetting.currentModelRevisionId))
    .where(and(eq(householdSetting.id, "household"), eq(householdSetting.currentModelId, pkg.modelId),
      eq(modelRevision.modelId, pkg.modelId), eq(modelRevision.status, "current"), eq(modelRevision.contentHash, pkg.fingerprint))).get();
  return current !== undefined;
}

/** Only advertise a map selection the installed revision still contains. */
export function mappedHouseLocations(db: Db, ids?: readonly string[]): Map<string, MappedPlace> {
  const mapped = new Map<string, MappedPlace>();
  if (ids?.length === 0) return mapped;
  const rows = db.select({
    id: location.id, kind: location.kind, node: modelNode.nodeId, nodeKind: modelNode.kind,
  }).from(location)
    .innerJoin(householdSetting, and(eq(householdSetting.id, "household"), eq(location.modelRevisionId, householdSetting.currentModelRevisionId)))
    .innerJoin(modelRevision, and(eq(modelRevision.id, location.modelRevisionId), eq(modelRevision.modelId, householdSetting.currentModelId), eq(modelRevision.status, "current")))
    .innerJoin(modelNode, and(eq(modelNode.revisionId, modelRevision.id), eq(modelNode.nodeId, location.modelNodeId)))
    .where(and(eq(location.needsReconciliation, false), ids ? inArray(location.id, [...ids]) : undefined)).all();
  for (const row of rows) {
    // Imported outdoor zones use the plot/driveway element as their selectable geometry.
    const kind = row.kind === "zone" ? "element" : row.kind;
    if (kind === "property" || row.nodeKind !== kind) continue;
    mapped.set(row.id, { selection: { kind, id: row.node }, href: `/house?sel=${kind}:${encodeURIComponent(row.node)}` });
  }
  return mapped;
}

/** Database locations also work for households that have not installed a model. */
export function equipmentAtLocationHref(id: string) {
  return `/equipment?location=${encodeURIComponent(id)}` as const;
}

export function locationRecordHref(place: { id: string; kind: LocationKind }, mapped: ReadonlyMap<string, MappedPlace>) {
  return mapped.get(place.id)?.href ?? (place.kind === "property" ? "/house" : equipmentAtLocationHref(place.id));
}

export function locationRecordLinks(db: Db, ids: string[]) {
  const links = new Map<string, { label: string; href: string }>();
  if (!ids.length) return links;
  const places = db.select({ id: location.id, name: location.name, kind: location.kind }).from(location).where(inArray(location.id, ids)).all();
  const mapped = mappedHouseLocations(db, ids);
  for (const place of places) links.set(place.id, { label: place.name, href: locationRecordHref(place, mapped) });
  return links;
}

export function equipmentLocationScope(db: Db, id: string) {
  const rows = db.all<{ id: string; name: string; kind: LocationKind }>(sql`
    WITH RECURSIVE places(id, name, kind) AS (
      SELECT id, name, kind FROM location WHERE id = ${id}
      UNION
      SELECT child.id, child.name, child.kind FROM location child JOIN places parent ON child.parent_id = parent.id
    )
    SELECT id, name, kind FROM places`);
  const root = rows.find(row => row.id === id);
  return root ? { name: root.name, kind: root.kind, ids: new Set(rows.map(row => row.id)) } : null;
}
