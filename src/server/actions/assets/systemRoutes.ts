"use server";

import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId } from "@/db/ids";
import { idempotencyKey, INFRA_MEDIA, infraRoute, system, systemAsset, SYSTEM_KINDS, type SystemKind } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { routeEquipmentShortlist } from "@/features/assets/houseSymbols";
import { routeSetupConflict, routeSetupTarget } from "@/features/assets/routeSetup";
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
const reviewedRoute = z.strictObject({ id: RowIdSchema, modelRevisionId: RowIdSchema, updatedAtMs: version });
const batch = {
  expectedAccountId: upsertSystemInput.shape.expectedAccountId,
  routes: z.array(reviewedRoute)
    .min(1).max(200).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  idempotencyKey: z.string().min(8).max(200),
};
const transfer = {
  ...batch,
  expectedAccountId: batch.expectedAccountId.unwrap(),
  sourceSystemId: RowIdSchema,
  expectedSourceUpdatedAtMs: version,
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
  z.strictObject({
    operation: z.literal("move"),
    ...transfer,
    systemId: RowIdSchema,
    expectedSystemUpdatedAtMs: version,
  }),
  z.strictObject({
    operation: z.literal("split"),
    ...transfer,
    name: upsertSystemInput.shape.name,
    kind: upsertSystemInput.shape.kind,
  }),
  z.strictObject({
    operation: z.literal("setup"),
    expectedAccountId: batch.expectedAccountId.unwrap(),
    routes: z.array(reviewedRoute.extend({
      medium: z.enum(INFRA_MEDIA).refine(medium => routeSetupTarget(medium) !== null),
      lifecycle: z.enum(["installed", "planned"]),
    })).min(1).max(200).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
    equipment: z.array(equipmentReview.shape.rows.element.extend({ kind: z.enum(SYSTEM_KINDS) }))
      .min(1).max(3 * SYSTEM_KINDS.length).refine(rows => new Set(rows.map(row => row.assetId)).size === rows.length &&
        [...Map.groupBy(rows, row => row.kind).values()].every(group => group.length <= 3)).optional(),
    idempotencyKey: batch.idempotencyKey,
  }),
]).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));

type Result = { changedCount: number; createdSystemId?: string; createdSystemIds?: string[]; addedCount?: number };
type Selection = z.infer<typeof input>["selection"];
type Target = { id: string; name: string; updatedAtMs: number; createKind: SystemKind | null; ids: string[] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function reviewedSource(tx: Db, selection: Selection) {
  if (selection.operation !== "move" && selection.operation !== "split") return null;
  const source = tx.select().from(system).where(eq(system.id, selection.sourceSystemId)).get();
  if (!source || source.status !== "active" || source.updatedAtMs !== selection.expectedSourceUpdatedAtMs ||
    (selection.operation === "move" && selection.systemId === source.id)) throw conflict("system_changed");
  return source;
}

function reviewedTargets(tx: Db, selection: Selection, ids: string[]): Target[] {
  if (selection.operation === "setup") {
    const active = tx.select({ name: system.name, kind: system.kind }).from(system).where(eq(system.status, "active")).all();
    const groups = new Map<SystemKind, Target>();
    for (const route of selection.routes) {
      const target = routeSetupTarget(route.medium);
      if (!target) throw new HttpError(400, "invalid_request");
      const group = groups.get(target.kind);
      if (group) {
        group.ids.push(route.id);
        continue;
      }
      if (routeSetupConflict(target, active)) throw conflict("system_setup_conflict");
      groups.set(target.kind, { id: newId(), name: target.name, updatedAtMs: 0, createKind: target.kind, ids: [route.id] });
    }
    return [...groups.values()];
  }
  if (selection.operation === "create" || selection.operation === "split") {
    // Compare inside BEGIN IMMEDIATE so a second create sees the first one, even across sessions.
    const key = systemNameKey(selection.name);
    const active = tx.select({ name: system.name }).from(system).where(eq(system.status, "active")).all();
    if (active.some(row => systemNameKey(row.name) === key)) throw conflict("system_name_taken");
    return [{ id: newId(), name: selection.name, updatedAtMs: 0, createKind: selection.kind, ids }];
  }
  const target = tx.select().from(system).where(eq(system.id, selection.systemId)).get();
  if (!target || target.updatedAtMs !== selection.expectedSystemUpdatedAtMs ||
    (selection.operation !== "unlink" && target.status !== "active")) throw conflict("system_changed");
  return [{ id: target.id, name: target.name, updatedAtMs: target.updatedAtMs, createKind: null, ids }];
}

/** Only the checked equipment is reviewed. Another unit appearing in House cannot
 * join a group, or invalidate the review of the chosen units. */
function reviewedMembers(tx: Db, selection: Selection, targets: Target[]) {
  const members = new Map<SystemKind, string[]>();
  const rows = selection.operation === "setup" ? selection.equipment
    : selection.operation === "create" ? selection.equipment?.rows : undefined;
  if (!rows) return members;
  const ids = rows.map(row => row.assetId);
  const current = houseGroupCandidates(tx, ids);
  const hashes = new Map(current.map(row => [row.id, row.reviewHash]));
  if (rows.some(row => hashes.get(row.assetId) !== row.reviewHash)) throw conflict("house_group_changed");
  if (selection.operation === "create") {
    members.set(selection.kind, ids);
  } else if (selection.operation === "setup" && selection.equipment) {
    for (const [kind, chosen] of Map.groupBy(selection.equipment, row => row.kind)) {
      if (!targets.some(target => target.createKind === kind)) throw new HttpError(400, "invalid_request");
      const eligible = new Set(routeEquipmentShortlist(kind, current).map(row => row.id));
      if (chosen.some(row => !eligible.has(row.assetId))) throw conflict("house_group_changed");
      members.set(kind, chosen.map(row => row.assetId));
    }
  }
  return members;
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
    const source = reviewedSource(tx, selection);
    const previousSystemId = selection.operation === "unlink" ? selection.systemId : source?.id ?? null;
    const ids = routes.map(route => route.id);
    const current = new Map(systemRoutesInTransaction(tx, ids).map(route => [route.id, route]));
    for (const reviewed of routes) {
      const row = current.get(reviewed.id);
      // Only explicit transfers may reassign a link. Obsolete runs can only be detached.
      if (!row || row.modelRevisionId !== reviewed.modelRevisionId || row.updatedAtMs !== reviewed.updatedAtMs ||
        ("medium" in reviewed && (row.medium !== reviewed.medium || row.lifecycle !== reviewed.lifecycle)) ||
        row.systemId !== previousSystemId || (linking && !row.available)) {
        throw conflict("system_routes_changed");
      }
    }

    const targets = reviewedTargets(tx, selection, ids);
    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    const stamp = {
      updatedBy: userId,
      updatedAtMs: Math.max(now, source ? source.updatedAtMs + 1 : 0,
        ...targets.map(target => target.updatedAtMs + 1), ...routes.map(route => route.updatedAtMs + 1)),
    };
    const receipt: Result = { changedCount: ids.length };
    const membersByKind = reviewedMembers(tx, selection, targets);
    if (selection.operation === "setup") receipt.createdSystemIds = targets.map(target => target.id);
    if (source) tx.update(system).set(stamp).where(eq(system.id, source.id)).run();
    for (const { id: systemId, createKind, name, ids: routeIds } of targets) {
      if (createKind !== null) {
        const members = membersByKind.get(createKind) ?? [];
        tx.insert(system).values({
          id: systemId, name, kind: createKind, status: "active",
          createdBy: userId, createdAtMs: now, ...stamp,
        }).run();
        if (members.length) {
          tx.insert(systemAsset).values(members.map(assetId => ({ systemId, assetId }))).run();
          receipt.addedCount = (receipt.addedCount ?? 0) + members.length;
        }
        writeAudit(tx, ctx, {
          entityTable: "system", entityId: systemId, action: "created",
          summary: `Created ${name} with ${routeIds.length} ${routeIds.length === 1 ? "route" : "routes"}` +
            (members.length ? ` and ${members.length} ${members.length === 1 ? "unit" : "units"}` : ""),
          requestId,
        });
        if (selection.operation === "create" || selection.operation === "split") receipt.createdSystemId = systemId;
      } else {
        tx.update(system).set(stamp).where(eq(system.id, systemId)).run();
      }
      // Never round-trip the polyline, endpoints, photos or lifecycle through a geometry save.
      tx.update(infraRoute).set({ ...stamp, systemId: linking ? systemId : null })
        .where(inArray(infraRoute.id, routeIds)).run();
      for (const id of routeIds) {
        writeAudit(tx, ctx, {
          entityTable: "infra_route", entityId: id, action: "updated",
          summary: source ? `Moved from ${source.name} to ${name}` : `${linking ? "Linked to" : "Unlinked from"} ${name}`,
          changes: { systemId: [previousSystemId, linking ? systemId : null] },
          requestId,
        });
      }
    }
    tx.insert(idempotencyKey).values({
      key, userId, createdAtMs: now, responseJson: JSON.stringify({ payload, ...receipt }),
    }).run();
    return receipt;
  });
  revalidatePath("/equipment/systems");
  revalidatePath("/house");
  if (result.createdSystemId || result.createdSystemIds) {
    revalidatePath("/equipment");
    revalidatePath("/(app)/equipment/[assetId]", "page");
  }
  return result;
});
