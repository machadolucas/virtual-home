"use server";

import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId } from "@/db/ids";
import { idempotencyKey, infraRoute, system, systemAsset } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { systemNameKey } from "@/features/assets/systemName";
import { RowIdSchema } from "@/features/projects/wire";
import { freshAction, SYSTEM_ROUTES_RECEIPT_PREFIX } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { systemRoutesInTransaction } from "@/server/queries/assets/systemRoutes";
import { userContext } from "@/server/queries/settings/household";
import { upsertSystemInput } from "./schemas";

const version = z.number().int().nonnegative();
// A route can serve equipment from several symbol groups. Each unit must be explicitly reviewed.
const equipmentReview = upsertSystemInput.shape.expectedHouseGroup.unwrap().omit({ group: true })
  .refine(({ rows }) => new Set(rows.map(row => row.assetId)).size === rows.length);
const batch = {
  expectedAccountId: upsertSystemInput.shape.expectedAccountId,
  routes: z.array(z.strictObject({ id: RowIdSchema, modelRevisionId: RowIdSchema, updatedAtMs: version }))
    .min(1).max(200).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  idempotencyKey: z.string().min(8).max(200),
};
const input = z.discriminatedUnion("operation", [
  // Keep the field order used by existing link and unlink receipt digests.
  z.strictObject({
    systemId: RowIdSchema,
    expectedSystemUpdatedAtMs: version,
    operation: z.enum(["link", "unlink"]),
    ...batch,
  }),
  z.strictObject({
    operation: z.literal("create"),
    name: upsertSystemInput.shape.name,
    kind: upsertSystemInput.shape.kind,
    equipment: equipmentReview.optional(),
    ...batch,
  }),
]).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));

type Result = { changedCount: number; createdSystemId?: string; addedCount?: number };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function reviewedTarget(tx: Db, selection: z.infer<typeof input>["selection"]) {
  if (selection.operation === "create") {
    // Compare inside BEGIN IMMEDIATE so a second create sees the first one, even across sessions.
    const key = systemNameKey(selection.name);
    const active = tx.select({ name: system.name }).from(system).where(eq(system.status, "active")).all();
    if (active.some(row => systemNameKey(row.name) === key)) throw conflict("system_name_taken");
    return { id: newId(), name: selection.name, updatedAtMs: 0 };
  }
  const target = tx.select().from(system).where(eq(system.id, selection.systemId)).get();
  if (!target || target.updatedAtMs !== selection.expectedSystemUpdatedAtMs ||
    (selection.operation === "link" && target.status !== "active")) throw conflict("system_changed");
  return target;
}

export const changeSystemRoutes = freshAction(input, ({ requestId, selection }, session) => {
  const { routes } = selection;
  const userId = session.user.id;
  if (selection.expectedAccountId && selection.expectedAccountId !== userId) throw new HttpError(403, "account_changed");
  const equipment = selection.operation === "create" ? selection.equipment : undefined;
  if (equipment && equipment.accountId !== userId) throw new HttpError(403, "account_changed");
  const key = SYSTEM_ROUTES_RECEIPT_PREFIX + digest([userId, requestId]);
  const payload = digest(selection);
  const result = writeTx<Result>(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey)
      .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (prior) {
      const { payload: savedPayload, ...receipt } = JSON.parse(prior.responseJson) as Result & { payload: string };
      if (savedPayload !== payload) throw conflict("system_routes_changed");
      return receipt;
    }

    const linking = selection.operation !== "unlink";
    const target = reviewedTarget(tx, selection);
    const systemId = target.id;
    const ids = routes.map(route => route.id);
    const current = new Map(systemRoutesInTransaction(tx, ids).map(route => [route.id, route]));
    for (const reviewed of routes) {
      const row = current.get(reviewed.id);
      // Even an obsolete run can be explicitly detached from its own system. Never move a link.
      if (!row || row.modelRevisionId !== reviewed.modelRevisionId || row.updatedAtMs !== reviewed.updatedAtMs ||
        (linking ? !row.available || row.systemId !== null : row.systemId !== systemId)) {
        throw conflict("system_routes_changed");
      }
    }

    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    const stamp = {
      updatedBy: userId,
      updatedAtMs: Math.max(now, target.updatedAtMs + 1, ...routes.map(route => route.updatedAtMs + 1)),
    };
    const receipt: Result = { changedCount: ids.length };
    if (selection.operation === "create") {
      const members = equipment?.rows.map(row => row.assetId) ?? [];
      if (equipment) {
        const currentMembers = new Map(houseGroupCandidates(tx, members).map(row => [row.id, row.reviewHash]));
        if (equipment.rows.some(row => currentMembers.get(row.assetId) !== row.reviewHash)) {
          throw conflict("house_group_changed");
        }
      }
      tx.insert(system).values({
        id: systemId, name: target.name, kind: selection.kind, status: "active",
        createdBy: userId, createdAtMs: now, ...stamp,
      }).run();
      if (members.length) {
        tx.insert(systemAsset).values(members.map(assetId => ({ systemId, assetId }))).run();
        receipt.addedCount = members.length;
      }
      writeAudit(tx, ctx, {
        entityTable: "system", entityId: systemId, action: "created",
        summary: `Created ${target.name} with ${ids.length} ${ids.length === 1 ? "route" : "routes"}` +
          (members.length ? ` and ${members.length} ${members.length === 1 ? "unit" : "units"}` : ""),
        requestId,
      });
      receipt.createdSystemId = systemId;
    } else {
      tx.update(system).set(stamp).where(eq(system.id, systemId)).run();
    }
    // Never round-trip the polyline, endpoints, photos or lifecycle through a geometry save.
    tx.update(infraRoute).set({ ...stamp, systemId: linking ? systemId : null })
      .where(inArray(infraRoute.id, ids)).run();
    for (const id of ids) {
      writeAudit(tx, ctx, {
        entityTable: "infra_route", entityId: id, action: "updated",
        summary: `${linking ? "Linked to" : "Unlinked from"} ${target.name}`,
        changes: { systemId: linking ? [null, systemId] : [systemId, null] },
        requestId,
      });
    }
    tx.insert(idempotencyKey).values({
      key, userId, createdAtMs: now, responseJson: JSON.stringify({ payload, ...receipt }),
    }).run();
    return receipt;
  });
  revalidatePath("/equipment/systems");
  revalidatePath("/house");
  if (result.createdSystemId) {
    revalidatePath("/equipment");
    revalidatePath("/(app)/equipment/[assetId]", "page");
  }
  return result;
});
