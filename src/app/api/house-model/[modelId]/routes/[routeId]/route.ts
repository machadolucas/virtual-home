/**
 * DELETE /api/house-model/[modelId]/routes/[routeId]
 *
 * **Soft by default.** A pipe that was cut out of a wall in 2019 is not a mistake to erase; it is
 * the answer to "why is there a capped stub behind the panel?". So a delete sets
 * `lifecycle = 'removed'` and stamps `removed_on`, which is exactly what the renovation-date
 * filter reads, and the run keeps its polyline, its photos and its project link.
 *
 * `?hard=1` is the escape hatch for a route that was drawn *wrongly* — a mis-click, a duplicate,
 * a run that turned out to be somewhere else entirely. That one really is a mistake, and it takes
 * its points and attachment links with it (`infra_route_point` cascades; the links are deleted
 * here because SQLite cannot declare a polymorphic FK).
 */
import { and, eq, inArray } from "drizzle-orm";
import { getDb, writeTx } from "@/db/client";
import { nowMs } from "@/db/ids";
import { attachmentLink, infraRoute, projectLink } from "@/db/schema";
import { authed, conflict, notFound } from "@/server/api/handler";
import { requireFreshSession } from "@/server/auth/session";
import { currentPackageForRequest, NO_STORE } from "@/server/house-model/http";
import { manifestIndexOf } from "@/server/house-model/package";
import { householdToday, revisionIdsFor } from "@/server/queries/infrastructure/model";
import { readRoute } from "@/server/queries/infrastructure/routes";

type Ctx = { params: Promise<{ modelId: string; routeId: string }> };

export const DELETE = authed<Ctx>(async (session, req, ctx) => {
  const hard = new URL(req.url).searchParams.get("hard") === "1";
  if (hard) await requireFreshSession();
  const { modelId, routeId } = await ctx.params;
  const pkg = await currentPackageForRequest(modelId);
  const index = manifestIndexOf(pkg);

  const db = getDb().db;
  const actor = typeof session.user.id === "string" ? session.user.id : null;

  writeTx(db, (tx) => {
    const revisionIds = revisionIdsFor(tx, modelId);
    const existing = tx
      .select({ systemId: infraRoute.systemId, removedOn: infraRoute.removedOn, updatedAtMs: infraRoute.updatedAtMs })
      .from(infraRoute)
      .where(and(eq(infraRoute.id, routeId), inArray(infraRoute.modelRevisionId, revisionIds)))
      .get();
    if (!existing) throw notFound("unknown_route");

    if (hard) {
      if (existing.systemId !== null) throw conflict("route_has_system", { systemId: existing.systemId });
      const link = tx.select({ projectId: projectLink.projectId }).from(projectLink)
        .where(and(eq(projectLink.entityKind, "infra_route"), eq(projectLink.entityId, routeId))).get();
      if (link) throw conflict("route_has_projects", { projectId: link.projectId });
      tx
        .delete(attachmentLink)
        .where(
          and(eq(attachmentLink.entityKind, "infra_route"), eq(attachmentLink.entityId, routeId)),
        )
        .run();
      tx.delete(infraRoute).where(eq(infraRoute.id, routeId)).run();
      return;
    }

    // Keep an existing removal date: re-deleting an already-removed run must not rewrite history.
    const removedOn = existing.removedOn ?? householdToday(tx);
    const updatedAtMs = Math.max(nowMs(), existing.updatedAtMs + 1);
    tx
      .update(infraRoute)
      .set({ lifecycle: "removed", flowState: "unknown", removedOn, updatedAtMs, updatedBy: actor })
      .where(eq(infraRoute.id, routeId))
      .run();
  });
  if (hard) return new Response(null, { status: 204, headers: NO_STORE });

  const route = readRoute(db, modelId, index, routeId);
  return Response.json({ route, softDeleted: true }, { headers: NO_STORE });
});
