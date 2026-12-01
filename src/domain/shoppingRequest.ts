import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import { part, shoppingRequest } from "@/db/schema";
import { ConflictError, ValidationError } from "./errors";
import { writeAudit, type DomainContext } from "./inventory";

type RequestedPart = Pick<typeof part.$inferSelect, "id" | "trackingMode" | "stockMode" | "archivedAtMs">;
export type ShoppingRequestState = { partId: string; remainingMilli: number; version: string | null };

/** Replace an explicitly reviewed quantity or apply a receipt to it, inside the caller's writeTx. */
export function changeShoppingRequest(
  tx: Db, ctx: DomainContext, item: RequestedPart, expectedVersion: string | null,
  change: { remainingMilli: number } | { receivedMilli: number },
): ShoppingRequestState {
  const partId = item.id;
  const current = tx.select().from(shoppingRequest).where(eq(shoppingRequest.partId, partId)).get();
  const before = current?.remainingMilli ?? 0;
  if ((current?.version ?? null) !== expectedVersion) {
    throw new ConflictError("shopping_request_changed", "The requested quantity changed.", {
      partId, remainingMilli: before, version: current?.version ?? null,
    });
  }
  const receiving = "receivedMilli" in change;
  const qty = receiving ? change.receivedMilli : change.remainingMilli;
  if (!Number.isSafeInteger(qty) || qty < 0 || (receiving && (qty === 0 || !current))) {
    throw new ValidationError("shopping_quantity_invalid", "Choose a valid quantity.");
  }
  if (qty > 0 && (item.archivedAtMs !== null || item.stockMode !== "stocked")) {
    throw new ValidationError("shopping_part_unavailable", "Choose an active, stocked supply.");
  }
  if (item.trackingMode === "discrete" && qty % 1000 !== 0) {
    throw new ValidationError("qty_not_whole_unit", "This supply is counted in whole units.");
  }
  const remainingMilli = receiving ? Math.max(0, before - qty) : qty;
  const now = ctx.clock.now();
  const version = remainingMilli > 0 ? newId() : null;
  if (version === null) {
    if (!current) return { partId, remainingMilli, version };
    tx.delete(shoppingRequest).where(eq(shoppingRequest.partId, partId)).run();
  } else {
    const updated = { remainingMilli, version, updatedAtMs: now, updatedBy: ctx.actorUserId };
    tx.insert(shoppingRequest).values({ partId, createdBy: ctx.actorUserId, createdAtMs: now, ...updated })
      .onConflictDoUpdate({ target: shoppingRequest.partId, set: updated }).run();
  }
  const action = !current ? "created" : remainingMilli === 0 ? "cleared" : "updated";
  writeAudit(tx, ctx, {
    entityTable: "shopping_request", entityId: partId,
    action,
    summary: receiving ? "Applied receipt to one-time shopping request" : "Changed one-time shopping request",
    changes: action === "updated" ? { remainingMilli: [before, remainingMilli] } : undefined,
  });
  return { partId, remainingMilli, version };
}
