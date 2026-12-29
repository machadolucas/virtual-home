"use server";

import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { idempotencyKey, infraRoute, system } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { RowIdSchema } from "@/features/projects/wire";
import { freshAction, SYSTEM_ROUTES_RECEIPT_PREFIX } from "@/server/api/action";
import { conflict } from "@/server/api/handler";
import { systemRoutesInTransaction } from "@/server/queries/assets/systemRoutes";
import { userContext } from "@/server/queries/settings/household";

const version = z.number().int().nonnegative();
const input = z.strictObject({
  systemId: RowIdSchema,
  expectedSystemUpdatedAtMs: version,
  operation: z.enum(["link", "unlink"]),
  routes: z.array(z.strictObject({ id: RowIdSchema, modelRevisionId: RowIdSchema, updatedAtMs: version }))
    .min(1).max(200).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  idempotencyKey: z.string().min(8).max(200),
  // The write and its user- and payload-bound receipt must commit together.
}).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const changeSystemRoutes = freshAction(input, ({ requestId, selection }, session) => {
  const { systemId, expectedSystemUpdatedAtMs, operation, routes } = selection;
  const userId = session.user.id;
  const key = SYSTEM_ROUTES_RECEIPT_PREFIX + digest([userId, requestId]);
  const payload = digest(selection);
  const result = writeTx(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey)
      .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (prior) {
      const receipt = JSON.parse(prior.responseJson) as { payload: string; changedCount: number };
      if (receipt.payload !== payload) throw conflict("system_routes_changed");
      return { changedCount: receipt.changedCount };
    }

    const linking = operation === "link";
    const target = tx.select().from(system).where(eq(system.id, systemId)).get();
    if (!target || target.updatedAtMs !== expectedSystemUpdatedAtMs || (linking && target.status !== "active")) {
      throw conflict("system_changed");
    }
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
    // Never round-trip the polyline, endpoints, photos or lifecycle through a geometry save.
    tx.update(infraRoute).set({ ...stamp, systemId: linking ? systemId : null })
      .where(inArray(infraRoute.id, ids)).run();
    tx.update(system).set(stamp).where(eq(system.id, systemId)).run();
    for (const id of ids) {
      writeAudit(tx, ctx, {
        entityTable: "infra_route", entityId: id, action: "updated",
        summary: `${linking ? "Linked to" : "Unlinked from"} ${target.name}`,
        changes: { systemId: linking ? [null, systemId] : [systemId, null] },
        requestId,
      });
    }
    const changedCount = ids.length;
    tx.insert(idempotencyKey).values({
      key, userId, createdAtMs: now, responseJson: JSON.stringify({ payload, changedCount }),
    }).run();
    return { changedCount };
  });
  revalidatePath("/equipment/systems");
  revalidatePath("/house");
  return result;
});
