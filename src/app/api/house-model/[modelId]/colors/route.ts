/**
 * Surface colour and finish choices, keyed by semantic surface id and stamped with the current
 * model revision for reconciliation. Both choices affect only the surface's own material.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { modelRevision, surfaceColorOverride } from "@/db/schema";
import { SurfaceFinishSchema, type SurfaceFinish } from "@/house/model/surfaceFinish";
import type { Surface } from "@/house/model/types";
import { authed, badRequest, conflict } from "@/server/api/handler";
import { currentPackageForRequest, NO_STORE } from "@/server/house-model/http";

type Ctx = { params: Promise<{ modelId: string }> };

const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const WriteSchema = z.object({
  surfaceId: Id,
  roomId: Id.nullish(),
  /** Missing leaves the channel alone. Null restores its automatic value. */
  colorHex: z.string().regex(/^#[0-9a-f]{6}$/).nullable().optional(),
  finish: SurfaceFinishSchema.nullable().optional(),
}).refine((write) => write.colorHex !== undefined || write.finish !== undefined, {
  message: "Include a colour or finish change",
});

const PatchSchema = z.object({
  fingerprint: z.string().min(8),
  writes: z.array(WriteSchema).min(1).max(500),
});

function parseFinish(json: string | null): SurfaceFinish | undefined {
  if (json === null) return undefined;
  try {
    const result = SurfaceFinishSchema.safeParse(JSON.parse(json));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function readAppearance(db: Db, modelId: string, known: ReadonlyMap<string, Surface>) {
  const rows = db
    .select({
      surfaceId: surfaceColorOverride.surfaceId,
      colorHex: surfaceColorOverride.colorHex,
      finishJson: surfaceColorOverride.finishJson,
      useModelColor: surfaceColorOverride.useModelColor,
    })
    .from(surfaceColorOverride)
    .where(eq(surfaceColorOverride.modelId, modelId))
    .all();

  const colors: [string, string][] = [];
  const finishes: [string, SurfaceFinish][] = [];
  const stale: string[] = [];
  for (const row of rows) {
    if (!known.has(row.surfaceId)) {
      stale.push(row.surfaceId);
      continue;
    }
    // Leave the colour absent for finish-only rows so clients use the live manifest's colour.
    if (!row.useModelColor) colors.push([row.surfaceId, row.colorHex]);
    const finish = parseFinish(row.finishJson);
    if (finish) finishes.push([row.surfaceId, finish]);
  }
  return { overrides: Object.fromEntries(colors), finishes: Object.fromEntries(finishes), stale };
}

export const GET = authed<Ctx>(async (_session, _req, ctx) => {
  const { modelId } = await ctx.params;
  const pkg = await currentPackageForRequest(modelId);
  const known = new Map(pkg.manifest.surfaces.map((surface) => [surface.id, surface]));
  return Response.json(readAppearance(getDb().db, modelId, known), { headers: NO_STORE });
});

export const PATCH = authed<Ctx>(async (session, req, ctx) => {
  const { modelId } = await ctx.params;
  const pkg = await currentPackageForRequest(modelId);
  const body = PatchSchema.parse(await req.json());
  if (body.fingerprint !== pkg.fingerprint)
    throw conflict("stale_fingerprint", { fingerprint: pkg.fingerprint });

  const known = new Map(pkg.manifest.surfaces.map((surface) => [surface.id, surface]));
  const unknown = body.writes.filter((write) => !known.has(write.surfaceId)).map((write) => write.surfaceId);
  if (unknown.length) throw badRequest("unknown_surface", { surfaceIds: unknown });

  const db = getDb().db;
  const actor = typeof session.user.id === "string" ? session.user.id : null;
  const at = nowMs();
  const appearance = writeTx(db, (tx) => {
    const revision = tx
      .select({ id: modelRevision.id })
      .from(modelRevision)
      .where(and(
        eq(modelRevision.modelId, modelId),
        eq(modelRevision.status, "current"),
        eq(modelRevision.contentHash, pkg.fingerprint),
      ))
      .get();
    if (!revision)
      throw conflict("model_revision_missing", {
        hint: "Import the model package first. Surface changes are available for this session.",
      });

    for (const write of body.writes) {
      const surface = known.get(write.surfaceId)!;
      const match = and(
        eq(surfaceColorOverride.modelId, modelId),
        eq(surfaceColorOverride.surfaceId, write.surfaceId),
      );
      const existing = tx
        .select({
          colorHex: surfaceColorOverride.colorHex,
          finishJson: surfaceColorOverride.finishJson,
          useModelColor: surfaceColorOverride.useModelColor,
        })
        .from(surfaceColorOverride)
        .where(match)
        .get();
      const colorOverride = write.colorHex === undefined
        ? (existing?.useModelColor ? null : existing?.colorHex ?? null)
        : write.colorHex;
      const finishJson = write.finish === undefined
        ? existing?.finishJson ?? null
        : write.finish && JSON.stringify(write.finish);
      if (colorOverride === null && finishJson === null) {
        if (existing) tx.delete(surfaceColorOverride).where(match).run();
        continue;
      }

      const values = {
        modelRevisionId: revision.id,
        roomId: write.roomId ?? surface.roomId ?? null,
        colorHex: colorOverride ?? surface.defaultColor.toLowerCase(),
        useModelColor: colorOverride === null,
        finishJson,
        needsReconciliation: false,
        updatedAtMs: at,
        updatedBy: actor,
      };
      tx.insert(surfaceColorOverride).values({
        ...values,
        id: newId(),
        modelId,
        surfaceId: write.surfaceId,
        createdAtMs: at,
        createdBy: actor,
      }).onConflictDoUpdate({
        target: [surfaceColorOverride.modelId, surfaceColorOverride.surfaceId],
        set: values,
      }).run();
    }

    return readAppearance(tx, modelId, known);
  });

  return Response.json(appearance, { headers: NO_STORE });
});
