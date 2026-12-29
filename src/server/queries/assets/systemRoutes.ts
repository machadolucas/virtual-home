import "server-only";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { readTx, type Db } from "@/db/client";
import { routeReferences } from "@/features/projects/routeReferences";
import {
  HOUSEHOLD_SETTING_ID, householdSetting, infraEndpoint, infraRoute, infraRoutePoint,
  location, modelNode, modelRevision, type InfraCertainty, type InfraLifecycle, type InfraMedium,
} from "@/db/schema";

export interface SystemRoute {
  id: string;
  reference?: string;
  name: string;
  medium: InfraMedium;
  lifecycle: InfraLifecycle;
  certainty: InfraCertainty;
  isEstimated: boolean;
  systemId: string | null;
  modelRevisionId: string;
  updatedAtMs: number;
  available: boolean;
  lengthM: number | null;
  places: string[];
  endpoints: string[];
  nominalSize: string | null;
}

export function listSystemRoutes(db: Db): SystemRoute[] {
  const rows = readTx(db, tx => systemRoutesInTransaction(tx));
  const references = routeReferences(rows);
  return rows.map(row => references.has(row.id) ? { ...row, reference: references.get(row.id) } : row);
}

/** Reuse the picker checks at save time, scoped to the reviewed rows inside the write lock. */
export function systemRoutesInTransaction(tx: Db, ids?: string[]): SystemRoute[] {
  const current = tx.select({ id: modelRevision.id }).from(householdSetting)
    .innerJoin(modelRevision, and(eq(modelRevision.id, householdSetting.currentModelRevisionId),
      eq(modelRevision.modelId, householdSetting.currentModelId), eq(modelRevision.status, "current")))
    .where(eq(householdSetting.id, HOUSEHOLD_SETTING_ID)).get();
  const candidates = current ? and(eq(infraRoute.modelRevisionId, current.id),
    inArray(infraRoute.lifecycle, ["installed", "planned"]), isNull(infraRoute.removedOn),
    eq(infraRoute.needsReconciliation, false)) : sql`false`;
  // Keep every existing link visible even if the package is gone or a run was removed.
  const rows = tx.select({
    id: infraRoute.id, name: infraRoute.name, medium: infraRoute.medium, lifecycle: infraRoute.lifecycle,
    certainty: infraRoute.certainty, isEstimated: infraRoute.isEstimated, systemId: infraRoute.systemId,
    modelRevisionId: infraRoute.modelRevisionId, updatedAtMs: infraRoute.updatedAtMs, nominalSize: infraRoute.nominalSize,
    fromEndpointId: infraRoute.fromEndpointId, toEndpointId: infraRoute.toEndpointId,
    offsetSurfaceId: infraRoute.offsetSurfaceId,
  }).from(infraRoute)
    .where(and(or(isNotNull(infraRoute.systemId), candidates), ids && inArray(infraRoute.id, ids)))
    .orderBy(asc(infraRoute.name), asc(infraRoute.id)).all();
  if (!rows.length) return [];

  // Only current, reconciled candidates contribute geometry, even for an existing link.
  const points = tx.select({
    routeId: infraRoutePoint.routeId, floorId: infraRoutePoint.floorId, roomId: infraRoutePoint.roomId,
    nodeId: infraRoutePoint.modelNodeId, needsReconciliation: infraRoutePoint.needsReconciliation,
    x: infraRoutePoint.posX, y: infraRoutePoint.posY, z: infraRoutePoint.posZ,
  }).from(infraRoutePoint).innerJoin(infraRoute, eq(infraRoute.id, infraRoutePoint.routeId))
    .where(and(candidates, ids && inArray(infraRoute.id, ids)))
    .orderBy(asc(infraRoutePoint.routeId), asc(infraRoutePoint.seq)).all();
  const byRoute = new Map<string, typeof points>();
  const nodeIds = new Set<string>();
  const endpointIds = new Set<string>();
  for (const point of points) {
    const list = byRoute.get(point.routeId) ?? [];
    list.push(point);
    byRoute.set(point.routeId, list);
    for (const id of [point.floorId, point.roomId, point.nodeId]) if (id !== null) nodeIds.add(id);
  }
  for (const row of rows) {
    if (row.offsetSurfaceId !== null) nodeIds.add(row.offsetSurfaceId);
    if (row.fromEndpointId !== null) endpointIds.add(row.fromEndpointId);
    if (row.toEndpointId !== null) endpointIds.add(row.toEndpointId);
  }
  const endpoints = tx.select({
    id: infraEndpoint.id, name: infraEndpoint.name, nodeId: infraEndpoint.modelNodeId,
    revisionId: infraEndpoint.modelRevisionId, needsReconciliation: infraEndpoint.needsReconciliation,
  }).from(infraEndpoint).where(inArray(infraEndpoint.id, [...endpointIds])).all();
  const byEndpoint = new Map(endpoints.map(endpoint => [endpoint.id, endpoint]));
  for (const endpoint of endpoints) if (endpoint.nodeId !== null) nodeIds.add(endpoint.nodeId);

  // An import restamps the parent route. Its points can still reference vanished nodes.
  const nodes = recordedNodes(tx, current?.id, [...nodeIds]);
  return rows.flatMap(({ fromEndpointId, toEndpointId, offsetSurfaceId, ...row }) => {
    const path = byRoute.get(row.id) ?? [];
    let available = path.length >= 2 &&
      (offsetSurfaceId === null || nodes.get(offsetSurfaceId)?.kind === "surface");
    const labels: string[] = [];
    for (const id of [fromEndpointId, toEndpointId]) {
      if (id === null) continue;
      const endpoint = byEndpoint.get(id);
      if (!endpoint || endpoint.needsReconciliation || (endpoint.revisionId !== null && endpoint.revisionId !== current?.id) ||
        (endpoint.nodeId !== null && !nodes.has(endpoint.nodeId))) available = false;
      else labels.push(endpoint.name);
    }

    const places: string[] = [];
    let lengthM = 0;
    let previous: typeof path[number] | undefined;
    for (const point of path) {
      const floor = point.floorId === null ? undefined : nodes.get(point.floorId);
      const room = point.roomId === null ? undefined : nodes.get(point.roomId);
      if (point.needsReconciliation || (point.nodeId !== null && !nodes.has(point.nodeId)) ||
        (point.floorId !== null && floor?.kind !== "floor") || (point.roomId !== null && room?.kind !== "room") ||
        (floor && room && room.parentNodeId !== point.floorId)) {
        available = false;
        break;
      }
      if (previous) lengthM += Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z);
      if (!previous || point.floorId !== previous.floorId || point.roomId !== previous.roomId) {
        places.push([room?.name, floor?.name].filter(Boolean).join(" · ") || "Location not recorded");
      }
      previous = point;
    }
    if (!available && row.systemId === null) return [];
    return [{ ...row, available, lengthM: available ? lengthM : null, places: available ? places : [], endpoints: labels }];
  });
}

/** Fetch just the referenced nodes, with household display names where their mappings are verified. */
function recordedNodes(tx: Db, revision: string | undefined, ids: string[]) {
  const nodes = new Map<string, Pick<typeof modelNode.$inferSelect, "kind" | "parentNodeId" | "name">>();
  if (!revision) return nodes;
  for (let i = 0; i < ids.length; i += 500) {
    const rows = tx.select({
      nodeId: modelNode.nodeId, name: modelNode.name, kind: modelNode.kind,
      parentNodeId: modelNode.parentNodeId, displayName: location.name,
    }).from(modelNode).leftJoin(location, and(eq(location.modelRevisionId, modelNode.revisionId),
      eq(location.modelNodeId, modelNode.nodeId), eq(location.kind, modelNode.kind), eq(location.needsReconciliation, false)))
      .where(and(eq(modelNode.revisionId, revision), inArray(modelNode.nodeId, ids.slice(i, i + 500)))).all();
    for (const row of rows) nodes.set(row.nodeId, { ...row, name: row.displayName ?? row.name });
  }
  return nodes;
}
