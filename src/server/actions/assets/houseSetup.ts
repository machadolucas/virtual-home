"use server";

import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId } from "@/db/ids";
import { idempotencyKey, INFRA_MEDIA, infraRoute, system, systemAsset } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import {
  HOUSE_SETUP_KEYS, HOUSE_SETUP_ROUTE_LIMIT, houseSetupConflict, houseSetupGroups,
} from "@/features/assets/houseSetup";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { systemNameKey } from "@/features/assets/systemName";
import { RowIdSchema } from "@/features/projects/wire";
import { freshAction, SYSTEM_ROUTES_RECEIPT_PREFIX } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { systemRoutesInTransaction } from "@/server/queries/assets/systemRoutes";
import { userContext } from "@/server/queries/settings/household";
import { upsertSystemInput } from "./schemas";

const reviewedGroup = z.strictObject({
  key: z.enum(HOUSE_SETUP_KEYS),
  name: upsertSystemInput.shape.name,
  equipment: z.array(upsertSystemInput.shape.expectedHouseGroup.unwrap().shape.rows.element).max(SYSTEM_MEMBER_LIMIT),
  routes: z.array(z.strictObject({
    id: RowIdSchema, modelRevisionId: RowIdSchema, updatedAtMs: z.number().int().nonnegative(),
    medium: z.enum(INFRA_MEDIA), lifecycle: z.enum(["installed", "planned"]),
  })).max(HOUSE_SETUP_ROUTE_LIMIT),
}).refine(group => group.equipment.length + group.routes.length > 0);

// Transform away the generic replay key. This receipt covers an account and the exact review.
const input = z.strictObject({
  expectedAccountId: upsertSystemInput.shape.expectedAccountId.unwrap(),
  idempotencyKey: upsertSystemInput.shape.idempotencyKey.unwrap(),
  groups: z.array(reviewedGroup).min(1).max(HOUSE_SETUP_KEYS.length).refine(groups => {
    const units = groups.flatMap(group => group.equipment.map(row => row.assetId));
    const routes = groups.flatMap(group => group.routes.map(row => row.id));
    return new Set(groups.map(group => group.key)).size === groups.length &&
      units.length <= SYSTEM_MEMBER_LIMIT && new Set(units).size === units.length &&
      routes.length <= HOUSE_SETUP_ROUTE_LIMIT && new Set(routes).size === routes.length;
  }),
}).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));

type Group = z.infer<typeof reviewedGroup>;
type Result = { systems: { id: string; name: string; unitCount: number; routeCount: number }[] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Re-read the checked rows in two batches. Unchecked items and later additions
 * cannot enter the save or invalidate an otherwise unchanged selection. */
function reviewedGroups(tx: Db, groups: Group[]) {
  const active = tx.select({ name: system.name, kind: system.kind }).from(system)
    .where(eq(system.status, "active")).all();
  const names = new Set(active.map(row => systemNameKey(row.name)));
  for (const group of groups) {
    const name = systemNameKey(group.name);
    if (names.has(name)) throw conflict("system_name_taken");
    names.add(name);
    if (houseSetupConflict(group.key, active)) throw conflict("system_setup_conflict");
  }

  const assetIds = groups.flatMap(group => group.equipment.map(row => row.assetId));
  const routeIds = groups.flatMap(group => group.routes.map(row => row.id));
  const units = assetIds.length ? houseGroupCandidates(tx, assetIds) : [];
  const routes = routeIds.length ? systemRoutesInTransaction(tx, routeIds) : [];
  // Eligibility against active systems has already been checked above.
  const byKey = new Map(houseSetupGroups(units, routes, []).map(row => [row.key, row]));
  return groups.map(group => {
    const current = byKey.get(group.key);
    if (!current) throw conflict(group.equipment.length ? "house_group_changed" : "system_routes_changed");
    const hashes = new Map(current.equipment.map(row => [row.id, row.reviewHash]));
    if (group.equipment.some(row => hashes.get(row.assetId) !== row.reviewHash)) throw conflict("house_group_changed");
    const runs = new Map(current.routes.map(row => [row.id, row]));
    for (const reviewed of group.routes) {
      const row = runs.get(reviewed.id);
      if (!row || row.modelRevisionId !== reviewed.modelRevisionId || row.updatedAtMs !== reviewed.updatedAtMs ||
        row.medium !== reviewed.medium || row.lifecycle !== reviewed.lifecycle) throw conflict("system_routes_changed");
    }
    return { ...group, kind: current.kind };
  });
}

export const saveHouseSetup = freshAction(input, ({ requestId, selection }, session) => {
  const userId = session.user.id;
  if (selection.expectedAccountId !== userId) throw new HttpError(403, "account_changed");
  const key = SYSTEM_ROUTES_RECEIPT_PREFIX + digest(["house-setup-v1", userId, requestId]);
  const payload = digest(selection);
  const result = writeTx<Result>(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey)
      .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (prior) {
      const saved = JSON.parse(prior.responseJson) as Result & { payload: string };
      if (saved.payload !== payload) throw conflict("system_request_conflict");
      return { systems: saved.systems };
    }

    const groups = reviewedGroups(tx, selection.groups);
    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    const stamp = {
      updatedBy: userId,
      updatedAtMs: Math.max(now, ...groups.flatMap(group => group.routes.map(row => row.updatedAtMs + 1))),
    };
    const systems = groups.map(({ kind, name, equipment, routes }) => {
      const id = newId();
      tx.insert(system).values({
        id, name, kind, status: "active", createdBy: userId, createdAtMs: now, ...stamp,
      }).run();
      if (equipment.length) {
        tx.insert(systemAsset).values(equipment.map(({ assetId }) => ({ systemId: id, assetId }))).run();
      }
      const counts = [
        equipment.length && `${equipment.length} ${equipment.length === 1 ? "unit" : "units"}`,
        routes.length && `${routes.length} ${routes.length === 1 ? "route" : "routes"}`,
      ].filter(Boolean);
      writeAudit(tx, ctx, {
        entityTable: "system", entityId: id, action: "created",
        summary: `Created ${name} with ${counts.join(" and ")}`, requestId,
      });
      if (routes.length) {
        tx.update(infraRoute).set({ ...stamp, systemId: id })
          .where(inArray(infraRoute.id, routes.map(route => route.id))).run();
        for (const route of routes) {
          writeAudit(tx, ctx, {
            entityTable: "infra_route", entityId: route.id, action: "updated",
            summary: `Linked to ${name}`, changes: { systemId: [null, id] }, requestId,
          });
        }
      }
      return { id, name, unitCount: equipment.length, routeCount: routes.length };
    });
    tx.insert(idempotencyKey).values({
      key, userId, createdAtMs: now, responseJson: JSON.stringify({ payload, systems }),
    }).run();
    return { systems };
  });
  revalidatePath("/equipment/systems");
  revalidatePath("/equipment");
  revalidatePath("/(app)/equipment/[assetId]", "page");
  revalidatePath("/house");
  revalidatePath("/today");
  return result;
});
