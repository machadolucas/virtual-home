/**
 * GET / PUT / DELETE /api/house-model/[modelId]/endpoints
 *
 * The fixed things a route runs between: a manifold, a shutoff valve, a water meter, a
 * distribution board, a patch port. They exist independently of any route — the shutoff behind the
 * washing machine is worth recording even before the pipe to it is drawn — which is why they are
 * their own resource rather than a nested field.
 *
 * `DELETE ?id=<endpointId>` is a real delete, not a soft one: an endpoint carries no history of its
 * own, and `infra_route.from/to_endpoint_id` are `ON DELETE SET NULL`, so a route survives losing
 * one and simply stops claiming where it ends.
 *
 * A position, when given, follows the same rule as every other coordinate: physical site metres in
 * `viewMode: "normal"`, in bounds, stamped with the current revision (CLAUDE.md rule 7).
 *
 * `endpoint.newAsset` is the maintenance bridge. A maintenance plan targets an `asset_id`, and
 * `infra_endpoint.asset_id` is the only link between an endpoint and a piece of equipment — so
 * creating the unit here, in the same transaction, is what lets a duct inlet carry a "clean the
 * vents" plan. Nothing about the maintenance schema changes; the endpoint simply gains something
 * a plan can already point at.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { asset, ENDPOINT_CREATE_RECEIPT_PREFIX, idempotencyKey, infraEndpoint, location } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { EndpointPutSchema } from "@/features/projects/wire";
import { authed, badRequest, conflict, HttpError, notFound } from "@/server/api/handler";
import { userContext } from "@/server/queries/settings/household";
import { currentPackageForRequest, NO_STORE } from "@/server/house-model/http";
import { manifestIndexOf } from "@/server/house-model/package";
import {
  assertInBounds,
  assertKnownNode,
  assertPhysicalViewMode,
  mm,
  requireCurrentRevisionId,
  revisionIdsFor,
} from "@/server/queries/infrastructure/model";
import { listEndpoints } from "@/server/queries/infrastructure/endpoints";

type Ctx = { params: Promise<{ modelId: string }> };

export const GET = authed<Ctx>(async (_session, _req, ctx) => {
  const { modelId } = await ctx.params;
  const pkg = await currentPackageForRequest(modelId);
  const index = manifestIndexOf(pkg);
  const { endpoints, stale } = listEndpoints(getDb().db, modelId, index);
  return Response.json({ endpoints, stale }, { headers: NO_STORE });
});

export const PUT = authed<Ctx>(async (session, req, ctx) => {
  const { modelId } = await ctx.params;
  const pkg = await currentPackageForRequest(modelId);
  const index = manifestIndexOf(pkg);

  const body = EndpointPutSchema.parse(await req.json());
  if (body.fingerprint !== pkg.fingerprint)
    throw conflict("stale_fingerprint", { fingerprint: pkg.fingerprint });
  assertPhysicalViewMode(body.viewMode);

  const e = body.endpoint;
  if (e.requestId && e.id) throw badRequest("endpoint_create_requires_new_record");
  const db = getDb().db;
  const position = e.position ?? null;
  if (position) assertInBounds(pkg, position);
  assertKnownNode(index, e.modelNodeId);
  if (position === null && e.locationId == null && e.modelNodeId == null)
    throw badRequest("endpoint_needs_a_place", {
      hint: "give a position, a locationId or a modelNodeId — an endpoint nobody can find is not a record",
    });

  if (e.assetId != null && e.newAsset != null)
    throw badRequest("asset_link_ambiguous", {
      hint: "link an existing unit or create a new one, not both",
    });

  if (e.locationId != null) {
    const found = db
      .select({ id: location.id })
      .from(location)
      .where(eq(location.id, e.locationId))
      .get();
    if (!found) throw conflict("unknown_location", { locationId: e.locationId });
  }
  if (e.assetId != null) {
    const found = db.select({ id: asset.id }).from(asset).where(eq(asset.id, e.assetId)).get();
    if (!found) throw conflict("unknown_asset", { assetId: e.assetId });
  }

  const existing = e.id
    ? db
        .select({ id: infraEndpoint.id, modelRevisionId: infraEndpoint.modelRevisionId })
        .from(infraEndpoint)
        .where(eq(infraEndpoint.id, e.id))
        .get()
    : undefined;
  const revisionIds = revisionIdsFor(db, modelId);
  if (existing && existing.modelRevisionId !== null && !revisionIds.includes(existing.modelRevisionId))
    throw conflict("endpoint_belongs_to_other_model", { endpointId: existing.id });

  /**
   * Where a unit created for this endpoint lives. An explicit `locationId` wins; otherwise the
   * household `location` row the import made for this model node, so equipment for a duct inlet
   * lands in the room the inlet is in instead of nowhere. Still nullable: a model without imported
   * locations is not a reason to refuse the unit.
   */
  const assetLocationId =
    e.locationId ??
    (e.modelNodeId != null && revisionIds.length > 0
      ? (db
          .select({ id: location.id })
          .from(location)
          .where(
            and(
              eq(location.modelNodeId, e.modelNodeId),
              inArray(location.modelRevisionId, revisionIds),
            ),
          )
          .get()?.id ?? null)
      : null);

  // A coordinate is what needs a revision to be interpretable; a location-only endpoint does not,
  // so it is accepted before the first model import instead of being blocked by it.
  const revisionId = position ? requireCurrentRevisionId(db, modelId, "endpoints") : null;

  const actor = typeof session.user.id === "string" ? session.user.id : null;
  const at = nowMs();
  const receipt = e.requestId ? {
    key: ENDPOINT_CREATE_RECEIPT_PREFIX + createHash("sha256").update(JSON.stringify([session.user.id, modelId, e.requestId])).digest("hex"),
    payloadHash: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
  } : null;
  const shared = {
    name: e.name,
    kind: e.kind,
    locationId: e.locationId ?? null,
    modelRevisionId: revisionId,
    modelNodeId: e.modelNodeId ?? null,
    posX: position ? mm(position[0]) : null,
    posY: position ? mm(position[1]) : null,
    posZ: position ? mm(position[2]) : null,
    needsReconciliation: false,
    notes: e.notes ?? null,
    updatedAtMs: at,
    updatedBy: actor,
  };

  const id = writeTx(db, (tx) => {
    if (receipt) {
      const previous = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
        .where(and(eq(idempotencyKey.key, receipt.key), eq(idempotencyKey.userId, session.user.id))).get();
      if (previous) {
        const saved = JSON.parse(previous.response) as { id: string; payloadHash: string };
        if (saved.payloadHash !== receipt.payloadHash) throw conflict("endpoint_already_saved");
        return saved.id;
      }
    }
    const id = existing?.id ?? e.id ?? newId();
    let assetId = e.assetId ?? null;
    if (e.newAsset) {
      // In service, not planned: the endpoint is being recorded because it is there. Retiring it
      // later records *when*, which is why there is no status field on this form.
      assetId = newId();
      tx
        .insert(asset)
        .values({
          id: assetId,
          name: e.newAsset.name,
          category: e.newAsset.category,
          locationId: assetLocationId,
          isVirtual: false,
          status: "installed",
          currency: "EUR",
          notes: `Created for the ${e.kind} “${e.name}”.`,
          createdAtMs: at,
          createdBy: actor,
          updatedAtMs: at,
          updatedBy: actor,
        })
        .run();
      writeAudit(tx, userContext(session, tx), {
        entityTable: "asset",
        entityId: assetId,
        action: "created",
        summary: `equipment ${e.newAsset.name} created for endpoint ${e.name}`,
      });
    }

    const values = { ...shared, assetId };
    if (existing) tx.update(infraEndpoint).set(values).where(eq(infraEndpoint.id, id)).run();
    else
      tx
        .insert(infraEndpoint)
        .values({ id, createdAtMs: at, createdBy: actor, ...values })
        .run();
    if (receipt) tx.insert(idempotencyKey).values({
      key: receipt.key, userId: session.user.id, createdAtMs: at,
      responseJson: JSON.stringify({ id, payloadHash: receipt.payloadHash }),
    }).run();
    return id;
  });

  const stored = listEndpoints(db, modelId, index).endpoints.find((row) => row.id === id);
  if (!stored) {
    if (receipt) throw conflict("saved_endpoint_removed");
    throw new HttpError(500, "endpoint_not_stored");
  }
  return Response.json({ endpoint: stored }, { headers: NO_STORE });
});

export const DELETE = authed<Ctx>(async (_session, req, ctx) => {
  const { modelId } = await ctx.params;
  await currentPackageForRequest(modelId);

  const id = new URL(req.url).searchParams.get("id");
  if (!id) throw badRequest("missing_id", { hint: "DELETE .../endpoints?id=<endpointId>" });

  const db = getDb().db;
  const revisionIds = revisionIdsFor(db, modelId);
  const existing = db
    .select({ id: infraEndpoint.id, modelRevisionId: infraEndpoint.modelRevisionId })
    .from(infraEndpoint)
    .where(eq(infraEndpoint.id, id))
    .get();
  if (
    !existing ||
    (existing.modelRevisionId !== null && !revisionIds.includes(existing.modelRevisionId))
  )
    throw notFound("unknown_endpoint");

  writeTx(db, (tx) => {
    tx.delete(infraEndpoint).where(eq(infraEndpoint.id, id)).run();
  });
  return new Response(null, { status: 204, headers: NO_STORE });
});
