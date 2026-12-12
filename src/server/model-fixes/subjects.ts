import "server-only";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import type { ModelFixSubject } from "@/house/modelFixTypes";

interface Row {
  fixId: string; fingerprint: string; kind: ModelFixSubject["kind"] | null;
  routeId: string | null; routeName: string | null; roomId: string | null; roomName: string | null;
  placementId: string | null; equipmentName: string | null; pointId: string | null;
}

/**
 * Read only the references for one page of fixes. A later binding supersedes an earlier
 * vent mark. Otherwise use the original model view, ignoring camera and system images.
 * Rooms belong to the capture revision. Route and equipment IDs can outlast that revision,
 * so resolve their current labels within the same model only.
 */
export function fixSubjects(db: Db, ids: string[]): Map<string, ModelFixSubject> {
  const subjects = new Map<string, ModelFixSubject>();
  if (!ids.length) return subjects;
  const rows = db.all<Row>(sql`
    WITH shots AS (
      SELECT s.fix_id, s.model_revision_id, s.created_at_ms, s.id,
        json_extract(s.viewpoint_json, '$.context.roomId') room,
        json_extract(s.viewpoint_json, '$.view.selection.kind') selection,
        json_extract(s.viewpoint_json, '$.view.selection.id') selected,
        json_extract(s.viewpoint_json, '$.fittingObservation.targetPointId') point,
        coalesce(json_extract(s.viewpoint_json, '$.fittingObservation.routeId'),
          json_extract(s.viewpoint_json, '$.routeMeasurement.routeId')) route,
        CASE WHEN json_type(s.viewpoint_json, '$.fittingObservation')='object' THEN 'fitting'
             WHEN json_type(s.viewpoint_json, '$.unlistedVent')='object' THEN 'unlistedVent'
             WHEN json_type(s.viewpoint_json, '$.routeMeasurement')='object' THEN 'measurement' END observation
      FROM model_fix_screenshot s
      WHERE s.fix_id IN (${sql.join(ids.map(id => sql`${id}`),sql`,`)}) AND s.source='viewer'
        AND json_extract(s.viewpoint_json, '$.imageSource') IS NULL
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY fix_id ORDER BY
        CASE WHEN observation IN ('fitting','unlistedVent') THEN created_at_ms END DESC,
        CASE WHEN observation IN ('fitting','unlistedVent') THEN id END DESC, created_at_ms, id) priority
      FROM shots
    ), chosen AS (
      SELECT fix_id, model_revision_id,
        coalesce(observation, CASE WHEN selection='equipment' THEN 'equipment'
          WHEN selection IN ('route','routePoint') THEN 'route'
          WHEN selection='room' OR room IS NOT NULL THEN 'room' END) kind,
        CASE WHEN selection='room' THEN selected ELSE room END roomId,
        coalesce(route, CASE WHEN selection='route' THEN selected END) routeId,
        coalesce(point, CASE WHEN selection='routePoint' THEN selected END) pointId,
        CASE WHEN selection='equipment' THEN selected END placementId
      FROM ranked WHERE priority=1
    )
    SELECT c.fix_id fixId, revision.content_hash fingerprint, c.kind, c.roomId, room.name roomName,
      c.placementId, a.name equipmentName, c.pointId, coalesce(c.routeId,r.id) routeId, r.name routeName
    FROM chosen c JOIN model_revision revision ON revision.id=c.model_revision_id
    LEFT JOIN model_node room ON room.revision_id=revision.id AND room.node_id=c.roomId AND room.kind='room'
    LEFT JOIN infra_route_point p ON p.id=c.pointId
    LEFT JOIN infra_route r ON r.id=coalesce(c.routeId,p.route_id) AND r.model_revision_id IN
      (SELECT id FROM model_revision WHERE model_id=revision.model_id)
    LEFT JOIN asset_placement place ON place.id=c.placementId AND place.model_revision_id IN
      (SELECT id FROM model_revision WHERE model_id=revision.model_id)
    LEFT JOIN asset a ON a.id=place.asset_id`);
  for (const row of rows) {
    if (!row.kind) continue;
    const subject: ModelFixSubject = { kind: row.kind, fingerprint: row.fingerprint };
    if (row.roomId) subject.roomId = row.roomId;
    if (row.roomName) subject.roomName = row.roomName.slice(0, 240);
    if (row.routeId) subject.routeId = row.routeId;
    if (row.routeName) subject.routeName = row.routeName.slice(0, 240);
    if (row.pointId) subject.pointId = row.pointId;
    if (row.placementId) subject.placementId = row.placementId;
    if (row.equipmentName) subject.equipmentName = row.equipmentName.slice(0, 240);
    subjects.set(row.fixId, subject);
  }
  return subjects;
}
