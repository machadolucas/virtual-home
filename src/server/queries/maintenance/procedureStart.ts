import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { asset } from "@/db/schema/assets";
import { procedure, procedureVersion } from "@/db/schema/procedures";

export interface PublishedVersion { id: string; version: number }

export interface ProcedureStart {
  procedureId: string;
  title: string;
  sourceEquipment: { id: string; name: string } | null;
  opened: PublishedVersion;
  current: PublishedVersion | null;
}

/** Resolve the instructions the reader opened and the version that could start new work today. */
export function readProcedureStart(db: Db, versionId: string): ProcedureStart | null {
  const active = alias(procedureVersion, "current_instructions");
  const row = db.select({
    procedureId: procedure.id, title: procedure.title, archived: procedure.archivedAtMs,
    sourceEquipment: { id: asset.id, name: asset.name },
    version: procedureVersion.version, currentId: active.id, currentVersion: active.version,
  }).from(procedureVersion)
    .innerJoin(procedure, eq(procedure.id, procedureVersion.procedureId))
    .leftJoin(asset, eq(asset.id, procedure.sourceAssetId))
    .leftJoin(active, and(eq(active.id, procedure.currentVersionId), eq(active.procedureId, procedure.id), eq(active.status, "published")))
    .where(and(eq(procedureVersion.id, versionId), inArray(procedureVersion.status, ["published", "superseded"]))).get();
  if (!row) return null;
  return {
    procedureId: row.procedureId, title: row.title, sourceEquipment: row.sourceEquipment,
    opened: { id: versionId, version: row.version },
    current: row.archived === null && row.currentId !== null && row.currentVersion !== null
      ? { id: row.currentId, version: row.currentVersion } : null,
  };
}
