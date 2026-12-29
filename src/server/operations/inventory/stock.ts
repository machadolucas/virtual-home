import "server-only";

import { saveLot } from "./lot";
import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  appAlert, asset, assetConsumable, idempotencyKey, partLot,
  PURCHASE_RECEIPT_PREFIX, SHOPPING_REQUEST_RECEIPT_PREFIX, stockTransaction,
} from "@/db/schema";
import { revalidatePath } from "@/server/operations/core";
import { getDb, writeTx, type Db } from "@/db/client";
import {
  adjustStockTake,
  explodeKit as explodeKitDomain,
  getPart,
  negativeStockAlertKey,
  purchase,
  raiseNegativeStockAlert,
  recordTransaction,
  shelfBalancesOn,
  resolveAlert,
  reverseTransaction,
  setEstimate as setEstimateDomain,
  undoExplode as undoExplodeDomain,
  writeAudit,
  type DomainContext,
} from "@/domain/inventory";
import { ConflictError, ValidationError } from "@/domain/errors";
import { changeShoppingRequest, type ShoppingRequestState } from "@/domain/shoppingRequest";
import { HttpError } from "@/server/api/handler";
import { instantOf, localDateOf, type LocalDate } from "@/domain/time";
import { isWholeUnit } from "@/features/inventory/units";
import { defineOperation as action } from "@/server/operations/core";
import { userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { EVENT_TOPICS, publish } from "@/server/events/outbox";
import {
  addPurchaseInput,
  setShoppingRequestInput,
  correctTransactionInput,
  explodeKitInput,
  setEstimateInput,
  stockTakeInput,
  recordUseInput,
  undoExplodeInput,
} from "@/server/actions/inventory/schemas";

/**
 * The ledger writes the supplies UI offers, each a thin wrapper over `@/domain/inventory`.
 *
 * These wrappers open the transaction, build the household-aware `DomainContext`, and
 * coordinate the writes and invalidations for each operation.
 */

function revalidateFor(partId: string): void {
  revalidatePath("/supplies");
  revalidatePath("/supplies/shopping");
  revalidatePath(`/supplies/${partId}`);
  // Equipment pages show consumable stock beside each part.
  revalidatePath("/equipment");
}

/**
 * A backdated movement happens at **noon** household-local on that date, not midnight.
 *
 * Midnight is the wrong choice twice over: it sits on the DST boundary in some zones, and a
 * purchase "on the 3rd" recorded at 00:00 sorts before everything else that day, which reads as
 * though it happened before movements it followed. Noon is unambiguous in every zone.
 */
function instantForLocalDate(date: string, tz: string): number {
  return instantOf(date, "12:00", tz);
}

function confirmShoppingAccount(expected: string | undefined, userId: string) {
  if (expected !== undefined && expected !== userId) throw new HttpError(403, "shopping_account_changed");
}

/** A first request or movement can race an edit to the item's unit. Check only
 * new writes inside the transaction so a lost reply can still be recovered. */
function reviewedPart(tx: Db, input: {
  partId: string;
  expectedQuantity?: Pick<ReturnType<typeof getPart>, "unit" | "trackingMode">;
}) {
  const current = getPart(tx, input.partId);
  const expected = input.expectedQuantity;
  if (expected && (expected.unit !== current.unit || expected.trackingMode !== current.trackingMode)) {
    throw new ConflictError("supply_counting_changed", "Check the current unit and counting method before saving.", {
      unit: current.unit, trackingMode: current.trackingMode,
    });
  }
  return current;
}

function shoppingChanged(tx: Db, partId: string, atMs: number) {
  publish(tx, [{ topic: EVENT_TOPICS.inventoryChanged, entityKey: partId, payload: { partId }, atMs }]);
}

export const setShoppingRequest = action(setShoppingRequestInput, (input, session) => {
  confirmShoppingAccount(input.expectedAccountId, session.user.id);
  const { db } = getDb();
  const key = SHOPPING_REQUEST_RECEIPT_PREFIX + createHash("sha256")
    .update(JSON.stringify([session.user.id, input.requestId])).digest("hex");
  // Preserve the original three-element receipt for requests without a reviewed quantity.
  const payloadHash = createHash("sha256").update(JSON.stringify([
    input.partId, input.remainingMilli, input.expectedVersion, ...(input.expectedQuantity ? [input.expectedQuantity] : []),
  ])).digest("hex");
  const result = mapDomainErrors(() => writeTx(db, tx => {
    const previous = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
    if (previous) {
      const saved = JSON.parse(previous.responseJson) as { payloadHash: string; result: ShoppingRequestState };
      if (saved.payloadHash !== payloadHash) {
        throw new ConflictError("shopping_request_conflict", "This submission already saved different shopping details.");
      }
      return saved.result;
    }
    const ctx = userContext(session, tx);
    const result = changeShoppingRequest(tx, ctx, reviewedPart(tx, input), input.expectedVersion, { remainingMilli: input.remainingMilli });
    const now = ctx.clock.now();
    tx.insert(idempotencyKey).values({ key, userId: session.user.id, responseJson: JSON.stringify({ payloadHash, result }), createdAtMs: now }).run();
    shoppingChanged(tx, input.partId, now);
    return result;
  }));
  revalidateFor(input.partId);
  return result;
});

export const addPurchase = action(addPurchaseInput, (input, session) => {
  confirmShoppingAccount(input.expectedAccountId, session.user.id);
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      if (input.newLot && input.lotId) {
        throw new ValidationError("receipt_lot_choice", "Choose an existing lot or create a new one.");
      }
      const newLot = input.newLot ? {
        label: input.newLot.label,
        expiresOn: input.newLot.expiresOn ?? null,
        initialQtyMilli: input.newLot.initialQtyMilli ?? null,
      } : null;
      const values = {
        partId: input.partId,
        qtyMilli: input.qtyMilli,
        lotId: input.lotId ?? null,
        storagePlaceId: input.storagePlaceId ?? null,
        unitPriceCents: input.unitPriceCents ?? null,
        occurredOn: input.occurredOn ?? null,
        notes: input.notes ?? null,
      };
      // Omit the new flag from the original payload shape unless it changes the write.
      const receipt = input.leaveStorageUnset && values.storagePlaceId === null
        ? { ...values, leaveStorageUnset: true as const }
        : values;
      // Older purchase dialogs submitted the same key as idempotencyKey.
      const requestId = input.requestId ?? input.idempotencyKey;
      const receiptKey = requestId === undefined ? null : PURCHASE_RECEIPT_PREFIX + createHash("sha256")
        .update(JSON.stringify([session.user.id, requestId])).digest("hex");
      // Keep old receipts replayable. Hash the entered lot details, never a generated lot id.
      const lotPayload = newLot ? { ...receipt, newLot } : receipt;
      const payload = {
        ...lotPayload, shoppingRequestVersion: input.shoppingRequestVersion, expectedQuantity: input.expectedQuantity,
      };
      const payloadHash = receiptKey === null ? null : createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      if (receiptKey !== null) {
        const previous = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
          .where(eq(idempotencyKey.key, receiptKey)).get();
        if (previous) {
          const saved = JSON.parse(previous.response) as { payloadHash: string; transactionId: string };
          if (saved.payloadHash !== payloadHash) {
            throw new ConflictError("purchase_request_conflict", "This request already recorded different purchase details");
          }
          return { transactionId: saved.transactionId, qtyMilli: values.qtyMilli };
        }
      }

      const ctx = userContext(session, tx);
      const partRow = reviewedPart(tx, input);
      if (partRow.trackingMode === "discrete" && !isWholeUnit(input.qtyMilli)) {
        throw new ValidationError(
          "qty_not_whole_unit",
          `${partRow.name} is counted in whole units — enter a whole number`,
          { qtyMilli: input.qtyMilli },
        );
      }
      const { occurredOn, ...movement } = receipt;
      const occurredAtMs = occurredOn === null ? ctx.clock.now() : instantForLocalDate(occurredOn, ctx.tz);
      if (input.shoppingRequestVersion !== undefined) {
        const now = ctx.clock.now();
        if (localDateOf(occurredAtMs, ctx.tz) > localDateOf(now, ctx.tz)) {
          throw new ValidationError("shopping_request_future_receipt", "Record the shopping receipt when the goods arrive.");
        }
        changeShoppingRequest(tx, ctx, partRow, input.shoppingRequestVersion, { receivedMilli: input.qtyMilli });
        shoppingChanged(tx, input.partId, now);
      }
      const lotId = newLot ? saveLot(tx, ctx, {
        ...newLot,
        partId: input.partId,
        purchasedOn: localDateOf(occurredAtMs, ctx.tz),
        storagePlaceId: movement.storagePlaceId ?? (input.leaveStorageUnset ? null : partRow.defaultStoragePlaceId),
        isOpen: false,
      }) : movement.lotId;
      const row = purchase(tx, ctx, {
        ...movement,
        lotId,
        occurredAtMs,
      });
      if (receiptKey !== null) {
        tx.insert(idempotencyKey).values({
          key: receiptKey,
          userId: session.user.id,
          responseJson: JSON.stringify({ payloadHash, transactionId: row.id }),
          createdAtMs: ctx.clock.now(),
        }).run();
      }
      return { transactionId: row.id, qtyMilli: row.qtyMilli };
    }),
  );
  revalidateFor(input.partId);
  return result;
});

/** A supply used outside a recorded task. The ledger row also confirms subsequent retries. */
export const recordUse = action(recordUseInput, (input, session) => {
  confirmShoppingAccount(input.expectedAccountId, session.user.id);
  const { db } = getDb();
  const result = mapDomainErrors(() => writeTx(db, tx => {
    const group = "supply.use:" + createHash("sha256")
      .update(JSON.stringify([session.user.id, input.requestId])).digest("hex");
    const previous = tx.select().from(stockTransaction).where(eq(stockTransaction.transactionGroupId, group)).get();
    const qtyMilli = -input.qtyMilli;
    const lotId = input.lotId ?? null;
    const notes = input.notes ?? null;
    if (previous) {
      if (previous.partId !== input.partId || previous.qtyMilli !== qtyMilli || previous.lotId !== lotId || previous.notes !== notes) {
        throw new ConflictError("stock_use_request_changed", "This request already recorded different supply use");
      }
      return { transactionId: previous.id, deltaMilli: previous.qtyMilli };
    }
    const partRow = reviewedPart(tx, input);
    const ctx = userContext(session, tx);
    const row = recordTransaction(tx, ctx, {
      partId: input.partId, lotId, qtyMilli, kind: "consumption", reason: "maintenance_consumption",
      transactionGroupId: group, notes,
    });
    const balances = shelfBalancesOn(tx, input.partId, row.occurredLocalDate);
    const lotBalance = lotId ? balances.lots.get(lotId) ?? 0 : 0;
    if (lotBalance < 0 || balances.totalMilli < 0) {
      const alert = raiseNegativeStockAlert(tx, ctx, partRow,
        lotBalance < 0 ? lotBalance : balances.totalMilli, lotBalance < 0 ? lotId : null, "Recording this use");
      if (alert) publish(tx, [{ topic: EVENT_TOPICS.alertChanged, entityKey: alert.id, payload: { action: "raised" }, atMs: ctx.clock.now() }]);
    }
    return { transactionId: row.id, deltaMilli: row.qtyMilli };
  }));
  revalidateFor(input.partId);
  revalidatePath("/today");
  revalidatePath("/settings/system");
  return result;
});

/**
 * A stock take records the **delta**, never the count. `adjustStockTake` returns `null` when the
 * shelf already matched, and that is a real, useful outcome: "counted, nothing changed" is worth
 * saying and not worth a ledger row.
 */
export const stockTake = action(stockTakeInput, (input, session) => {
  confirmShoppingAccount(input.expectedAccountId, session.user.id);
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const partRow = reviewedPart(tx, input);
      if (input.equipmentSource) {
        const { assetId, partName } = input.equipmentSource;
        const linked = tx.select({ id: assetConsumable.id }).from(assetConsumable)
          .innerJoin(asset, eq(asset.id, assetConsumable.assetId))
          .where(and(eq(asset.id, assetId), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
            eq(asset.isVirtual, false), eq(assetConsumable.partId, input.partId))).get();
        if (!linked || partRow.archivedAtMs !== null || partRow.stockMode !== "stocked" || partRow.name !== partName) {
          throw new ConflictError("equipment_supply_changed", "Check the equipment and its current supplies.");
        }
      }
      // Matching counts write no transaction, so they also need an explicit lot check.
      if (input.lotId && !tx.select({ id: partLot.id }).from(partLot)
        .where(and(eq(partLot.id, input.lotId), eq(partLot.partId, input.partId))).get()) {
        throw new ConflictError("supply_counting_changed", "Check the lot before counting.");
      }
      if (partRow.trackingMode === "discrete" && !isWholeUnit(input.countedMilli)) {
        throw new ValidationError(
          "qty_not_whole_unit",
          `${partRow.name} is counted in whole units — enter a whole number`,
          { countedMilli: input.countedMilli },
        );
      }
      const now = ctx.clock.now();
      const today = localDateOf(now, ctx.tz);
      const row = adjustStockTake(tx, ctx, {
        partId: input.partId,
        countedMilli: input.countedMilli,
        expectedBalanceMilli: input.expectedBalanceMilli,
        lotId: input.lotId ?? null,
        notes: input.notes ?? null,
        occurredAtMs:
          input.occurredOn === undefined ? now : instantForLocalDate(input.occurredOn, ctx.tz),
      });
      if (row === null) {
        // Still audited: "somebody counted and it matched" is evidence the number is trustworthy.
        writeAudit(tx, ctx, {
          entityTable: "part",
          entityId: input.partId,
          action: "stock_counted",
          summary: `stock take matched the ledger (${input.countedMilli} milli)`,
        });
      }
      const alertResolved = (input.occurredOn ?? today) === today &&
        resolveCountedStockAlert(tx, ctx, input.partId, today);
      return { row, alertResolved };
    }),
  );
  revalidateFor(input.partId);
  if (input.equipmentSource) revalidatePath(`/equipment/${input.equipmentSource.assetId}`);
  if (result.alertResolved) {
    revalidatePath("/today");
    revalidatePath("/settings/system");
  }
  return {
    transactionId: result.row?.id ?? null,
    deltaMilli: result.row?.qtyMilli ?? 0,
    matched: result.row === null,
  };
});

function resolveCountedStockAlert(tx: Db, ctx: DomainContext, partId: string, today: LocalDate): boolean {
  const dedupeKey = negativeStockAlertKey(partId);
  const alert = tx.select({ id: appAlert.id }).from(appAlert)
    .where(and(eq(appAlert.dedupeKey, dedupeKey), isNull(appAlert.resolvedAtMs))).get();
  if (!alert) return false;

  const balances = shelfBalancesOn(tx, partId, today);
  if (balances.totalMilli < 0 || [...balances.lots.values()].some(balance => balance < 0)) return false;

  resolveAlert(tx, ctx, dedupeKey);
  publish(tx, [{
    topic: EVENT_TOPICS.alertChanged,
    entityKey: alert.id,
    payload: { action: "resolved" },
    atMs: ctx.clock.now(),
  }]);
  return true;
}

export const explodeKit = action(explodeKitInput, (input, session) => {
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      return explodeKitDomain(tx, ctx, {
        kitPartId: input.kitPartId,
        count: input.count,
        storagePlaceId: input.storagePlaceId ?? null,
        notes: input.notes ?? null,
      });
    }),
  );
  revalidateFor(input.kitPartId);
  for (const row of result.componentRows) revalidatePath(`/supplies/${row.partId}`);
  return {
    groupId: result.groupId,
    componentPartIds: result.componentRows.map((row) => row.partId),
  };
});

export const undoExplode = action(undoExplodeInput, (input, session) => {
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      return undoExplodeDomain(tx, ctx, input.groupId, input.kitPartId);
    }),
  );
  revalidateFor(input.kitPartId);
  for (const row of result.rows) revalidatePath(`/supplies/${row.partId}`);
  return { reversalGroupId: result.reversalGroupId, rowCount: result.rows.length };
});

/**
 * Correct one ledger row. Never an UPDATE: the domain writes a mirror `correction` row that points
 * at the original, and `UNIQUE(reverses_transaction_id)` makes a second correction impossible —
 * which is why the UI hides the button once a row has been corrected.
 */
export const correctTransaction = action(correctTransactionInput, (input, session) => {
  const { db } = getDb();
  const row = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      return reverseTransaction(tx, ctx, input.transactionId, input.reason, input.notes, input.partId);
    }),
  );
  revalidateFor(input.partId);
  return { transactionId: row.id, qtyMilli: row.qtyMilli };
});

export const setEstimate = action(setEstimateInput, (input, session) => {
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      return setEstimateDomain(tx, ctx, input);
    }),
  );
  revalidateFor(input.partId);
  return {
    estimatePct: result.lot.estimatePct,
    remainingMilli: result.remainingMilli,
    transactionId: result.transaction?.id ?? null,
  };
});
