import "server-only";

import { saveLot } from "./lot";
import { createHash } from "node:crypto";
import { revalidatePath } from "@/server/operations/core";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { HttpError } from "@/server/api/handler";
import {
  idempotencyKey,
  kitComponent,
  part,
  partCompatibility,
  partSupplier,
  shoppingRequest,
  stockTransaction,
  PART_CREATE_RECEIPT_PREFIX,
  SUPPLIER_CREATE_RECEIPT_PREFIX,
  SUPPLIER_EDIT_RECEIPT_PREFIX,
} from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { getPart, writeAudit } from "@/domain/inventory";
import { defineOperation as action, type OperationActor } from "@/server/operations/core";
import { userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import {
  archivePartInput,
  createPartInput,
  removeSupplierInput,
  setKitComponentsInput,
  updatePartInput,
  upsertLotInput,
  upsertSupplierInput,
} from "@/server/actions/inventory/schemas";

/**
 * Part definition writes.
 *
 * Nothing here touches `stock_transaction` — creating a part does not create stock, and editing a
 * part's threshold does not move a number. That separation is what keeps the ledger the only
 * source of "how many do I have" (§1.8).
 */

function revalidateSupplies(partId?: string): void {
  revalidatePath("/supplies");
  revalidatePath("/supplies/shopping");
  if (partId !== undefined) revalidatePath(`/supplies/${partId}`);
}

/**
 * `stock_mode` is derived from a checkbox rather than exposed as an enum: the only legal
 * `not_stocked` row is a kit (`ck_part_kit_stock_mode`), and asking a person to pick between two
 * words that mean the same thing for 95 % of parts is a worse form.
 */
function stockModeOf(isKit: boolean, stocked: boolean): "stocked" | "not_stocked" {
  if (!isKit) return "stocked";
  return stocked ? "stocked" : "not_stocked";
}

/** Reject a reorder target below its threshold: it would suggest an order that stays below it. */
function assertReorderPair(
  thresholdMilli: number | null | undefined,
  targetMilli: number | null | undefined,
): void {
  if (
    thresholdMilli !== null &&
    thresholdMilli !== undefined &&
    targetMilli !== null &&
    targetMilli !== undefined &&
    targetMilli < thresholdMilli
  ) {
    throw new ValidationError(
      "reorder_target_below_threshold",
      "the reorder target must be at least the threshold, or every order would leave the part still low",
      { thresholdMilli, targetMilli },
    );
  }
}

export const createPart = action(createPartInput, (input, session) => {
  const { partId } = savePart(input, session);
  return { partId };
});

const supplyForWorkInput = createPartInput.pick({ name: true, unit: true }).extend({
  expectedAccountId: z.string().min(1).max(200),
  requestId: z.string().min(8).max(128),
}).strict();

export const createSupplyForWork = action(supplyForWorkInput, (draft, session) => {
  if (draft.expectedAccountId !== session.user.id) throw new HttpError(403, "plan_supply_account_changed");
  const input = createPartInput.parse({
    name: draft.name, unit: draft.unit, trackingMode: draft.unit === "pcs" ? "discrete" : "measured",
  });
  const receipt = {
    key: PART_CREATE_RECEIPT_PREFIX + createHash("sha256").update(JSON.stringify([session.user.id, draft.requestId])).digest("hex"),
    payloadHash: createHash("sha256").update(JSON.stringify([draft.name, draft.unit])).digest("hex"),
  };
  return savePart(input, session, receipt);
});

function savePart(input: z.output<typeof createPartInput>, session: OperationActor, receipt?: { key: string; payloadHash: string }) {
  const { db } = getDb();
  // Inside `mapDomainErrors` even though it runs before the transaction: a `ValidationError` that
  // escapes it reaches `action()` as a generic failure, and the screen would say "something went
  // wrong" where the domain had said exactly what was wrong.
  mapDomainErrors(() => {
    assertReorderPair(input.reorderThresholdMilli, input.reorderTargetMilli);
    if (!input.isKit && input.components.length > 0) {
      throw new ValidationError(
        "components_on_non_kit",
        "only a kit carries a parts list — tick “this is a kit” first",
      );
    }
    // The unique index covers individual units. Model-only suggestions can share a name.
    const equipment = new Set<string>();
    for (const { assetId, assetModelName } of input.compatibility) {
      if (!assetId && !assetModelName) {
        throw new ValidationError(
          "compatibility_target_missing",
          "a compatibility row needs either a piece of equipment or a model name",
        );
      }
      if (!assetId) continue;
      if (equipment.has(assetId)) {
        const message = "List each unit once. Choose another unit or remove the extra row.";
        throw new ValidationError("duplicate_compatible_equipment", message, {
          assetId, fieldErrors: { compatibility: [message] },
        });
      }
      equipment.add(assetId);
    }
  });

  const saved = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      if (receipt) {
        const previous = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
          .where(and(eq(idempotencyKey.key, receipt.key), eq(idempotencyKey.userId, session.user.id))).get();
        if (previous) {
          const saved = JSON.parse(previous.response) as { partId: string; payloadHash: string };
          if (saved.payloadHash !== receipt.payloadHash) throw new ConflictError("plan_supply_request_conflict", "This request already saved different supply details.");
          const current = getPart(tx, saved.partId);
          if (current.archivedAtMs !== null || current.unit !== input.unit) {
            throw new ConflictError("plan_supply_changed", "The saved supply’s unit or availability changed. Choose it again in Supplies.");
          }
          return { partId: current.id, name: current.name, unit: current.unit };
        }
      }
      const ctx = userContext(session, tx);
      const at = nowMs();
      const id = newId();
      tx.insert(part)
        .values({
          id,
          name: input.name,
          spec: input.spec ?? null,
          dimensions: input.dimensions ?? null,
          manufacturer: input.manufacturer ?? null,
          productCode: input.productCode ?? null,
          ean: input.ean ?? null,
          trackingMode: input.trackingMode,
          unit: input.unit,
          isKit: input.isKit,
          stockMode: stockModeOf(input.isKit, input.stocked),
          reorderThresholdMilli: input.reorderThresholdMilli ?? null,
          reorderTargetMilli: input.reorderTargetMilli ?? null,
          leadTimeDays: input.leadTimeDays ?? null,
          defaultStoragePlaceId: input.defaultStoragePlaceId ?? null,
          tracksLots: input.tracksLots,
          notes: input.notes ?? null,
          createdAtMs: at,
          createdBy: ctx.actorUserId,
          updatedAtMs: at,
          updatedBy: ctx.actorUserId,
        })
        .run();

      for (const component of input.components) {
        if (component.componentPartId === id) {
          throw new ValidationError("kit_self_component", "a kit cannot contain itself");
        }
        tx.insert(kitComponent)
          .values({
            kitPartId: id,
            componentPartId: component.componentPartId,
            qtyMilli: component.qtyMilli,
          })
          .run();
      }

      for (const supplier of input.suppliers) {
        tx.insert(partSupplier)
          .values({
            id: newId(),
            partId: id,
            supplierName: supplier.supplierName,
            supplierSku: supplier.supplierSku ?? null,
            url: supplier.url ?? null,
            lastPriceCents: supplier.lastPriceCents ?? null,
            currency: supplier.currency ?? "EUR",
            packQtyMilli: supplier.packQtyMilli ?? null,
            leadTimeDays: supplier.leadTimeDays ?? null,
            isPreferred: supplier.isPreferred,
            note: supplier.note ?? null,
          })
          .run();
      }

      for (const entry of input.compatibility) {
        tx.insert(partCompatibility)
          .values({
            id: newId(),
            partId: id,
            assetId: entry.assetId ?? null,
            assetModelName: entry.assetModelName ?? null,
            manufacturer: entry.manufacturer ?? null,
            confidence: entry.confidence,
            note: entry.note ?? null,
          })
          .run();
      }

      writeAudit(tx, ctx, {
        entityTable: "part",
        entityId: id,
        action: "created",
        summary: `part ${input.name} created`,
      });
      if (receipt) tx.insert(idempotencyKey).values({
        key: receipt.key, userId: session.user.id, createdAtMs: at,
        responseJson: JSON.stringify({ payloadHash: receipt.payloadHash, partId: id }),
      }).run();
      return { partId: id, name: input.name, unit: input.unit };
    }),
  );

  revalidateSupplies(saved.partId);
  return saved;
}

/**
 * True when this part has any movement recorded against it.
 *
 * `qty_milli` is a bare integer count of thousandths — the row does not carry its own unit. So the
 * unit on the part is what gives every historical row its meaning, and changing it silently
 * reinterprets the whole ledger: 2000 stops being "2 pieces" and starts being "2 litres".
 */
function hasStockHistory(tx: Db, partId: string): boolean {
  return (
    tx
      .select({ id: stockTransaction.id })
      .from(stockTransaction)
      .where(eq(stockTransaction.partId, partId))
      .limit(1)
      .get() !== undefined
  );
}

export const updatePart = action(updatePartInput, (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() => assertReorderPair(input.reorderThresholdMilli, input.reorderTargetMilli));

  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const before = getPart(tx, input.partId);
      // Changing `is_kit` after the fact would silently reinterpret every existing ledger row for
      // this part, so it is not editable. Create the right kind of part instead.
      if (before.isKit !== input.isKit) {
        throw new ValidationError(
          "is_kit_immutable",
          "whether a part is a kit cannot be changed later — its existing stock rows mean different things on each side of that line",
        );
      }
      // The same argument as `is_kit_immutable`, for the two other fields that decide what a
      // stored `qty_milli` *means*. Both are free to change while the ledger is still empty, which
      // is the case that matters in practice: fixing a mistake on a part nobody has bought yet.
      const unitChanged = before.unit !== input.unit;
      const goingDiscrete =
        before.trackingMode !== "discrete" && input.trackingMode === "discrete";
      if ((unitChanged || goingDiscrete) && hasStockHistory(tx, input.partId)) {
        if (unitChanged) {
          throw new ValidationError(
            "unit_immutable_with_history",
            "the unit cannot be changed once movements exist — every recorded amount is a count of thousandths of this unit, so changing it would silently reinterpret the whole ledger",
            { from: before.unit, to: input.unit },
          );
        }
        throw new ValidationError(
          "tracking_mode_immutable_with_history",
          "this part cannot become whole-units-only once movements exist — a recorded amount that is not a whole unit would become impossible to state",
          { from: before.trackingMode, to: input.trackingMode },
        );
      }
      const stockMode = stockModeOf(input.isKit, input.stocked);
      if (unitChanged || goingDiscrete || stockMode !== before.stockMode) {
        const request = tx.select({ remaining: shoppingRequest.remainingMilli }).from(shoppingRequest)
          .where(eq(shoppingRequest.partId, before.id)).get();
        if (request && (unitChanged || stockMode === "not_stocked" || (goingDiscrete && request.remaining % 1000 !== 0))) {
          throw new ConflictError("part_has_shopping_request", "Clear the one-time shopping request before changing how this item is counted.");
        }
      }
      const next = {
        name: input.name,
        spec: input.spec ?? null,
        dimensions: input.dimensions ?? null,
        manufacturer: input.manufacturer ?? null,
        productCode: input.productCode ?? null,
        ean: input.ean ?? null,
        trackingMode: input.trackingMode,
        unit: input.unit,
        stockMode,
        reorderThresholdMilli: input.reorderThresholdMilli ?? null,
        reorderTargetMilli: input.reorderTargetMilli ?? null,
        leadTimeDays: input.leadTimeDays ?? null,
        defaultStoragePlaceId: input.defaultStoragePlaceId ?? null,
        tracksLots: input.tracksLots,
        notes: input.notes ?? null,
        updatedAtMs: nowMs(),
        updatedBy: ctx.actorUserId,
      };
      tx.update(part).set(next).where(eq(part.id, input.partId)).run();

      const changes: Record<string, [unknown, unknown]> = {};
      for (const [key, value] of Object.entries(next)) {
        if (key === "updatedAtMs" || key === "updatedBy") continue;
        const previous = (before as unknown as Record<string, unknown>)[key];
        if (previous !== value) changes[key] = [previous, value];
      }
      if (Object.keys(changes).length > 0) {
        writeAudit(tx, ctx, {
          entityTable: "part",
          entityId: input.partId,
          action: "updated",
          summary: `part ${input.name} updated`,
          changes,
        });
      }
    }),
  );

  revalidateSupplies(input.partId);
  return { partId: input.partId };
});

export const setKitComponents = action(setKitComponentsInput, (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const kit = getPart(tx, input.partId);
      if (!kit.isKit) {
        throw new ValidationError("not_a_kit", "only a kit has a parts list", { partId: kit.id });
      }
      tx.delete(kitComponent).where(eq(kitComponent.kitPartId, input.partId)).run();
      for (const component of input.components) {
        if (component.componentPartId === input.partId) {
          throw new ValidationError("kit_self_component", "a kit cannot contain itself");
        }
        // Depth is capped at 1 here: a kit whose component is itself a kit would need the
        // acyclicity walk the design note allows up to depth 3, and nothing in the UI creates one.
        const component_ = getPart(tx, component.componentPartId);
        if (component_.isKit) {
          throw new ValidationError(
            "nested_kit",
            "a kit inside a kit is not supported — list the individual parts instead",
            { componentPartId: component_.id },
          );
        }
        tx.insert(kitComponent)
          .values({
            kitPartId: input.partId,
            componentPartId: component.componentPartId,
            qtyMilli: component.qtyMilli,
          })
          .run();
      }
      writeAudit(tx, ctx, {
        entityTable: "part",
        entityId: input.partId,
        action: "updated",
        summary: `kit contents set to ${input.components.length} component(s)`,
      });
    }),
  );
  revalidateSupplies(input.partId);
  return { partId: input.partId };
});

export const upsertSupplier = action(upsertSupplierInput, (input, session) => {
  const { db } = getDb();
  const supplierId = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const values = {
        partId: input.partId,
        supplierName: input.supplierName,
        supplierSku: input.supplierSku ?? null,
        url: input.url ?? null,
        lastPriceCents: input.lastPriceCents ?? null,
        currency: input.currency ?? "EUR",
        packQtyMilli: input.packQtyMilli ?? null,
        leadTimeDays: input.leadTimeDays ?? null,
        isPreferred: input.isPreferred,
        note: input.note ?? null,
      };
      const targetId = input.supplierId ?? null;
      // Keep the result with the mutation, scoped to this operation and actor. The same
      // implementation serves the browser and the authenticated operation API.
      const requestHash = input.requestId === undefined ? null : createHash("sha256")
        .update(JSON.stringify([session.user.id, input.requestId])).digest("hex");
      const payloadHash = requestHash === null ? null : createHash("sha256")
        .update(JSON.stringify([targetId, values])).digest("hex");
      if (requestHash !== null) {
        const previous = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
          .where(and(
            inArray(idempotencyKey.key, [
              `${SUPPLIER_CREATE_RECEIPT_PREFIX}${requestHash}`, `${SUPPLIER_EDIT_RECEIPT_PREFIX}${requestHash}`,
            ]),
            eq(idempotencyKey.userId, session.user.id),
          )).get();
        if (previous) {
          const saved = JSON.parse(previous.response) as { payloadHash?: string; supplierId?: string };
          if (saved.payloadHash !== payloadHash || typeof saved.supplierId !== "string") {
            throw new ConflictError("supplier_request_conflict", "This request already recorded different supplier details");
          }
          return saved.supplierId;
        }
      }
      const ctx = userContext(session, tx);
      getPart(tx, input.partId);
      // The partial unique index allows one preferred supplier per part, so demote the incumbent
      // in the same transaction rather than letting the insert fail.
      if (input.isPreferred) {
        tx.update(partSupplier)
          .set({ isPreferred: false })
          .where(and(eq(partSupplier.partId, input.partId), eq(partSupplier.isPreferred, true)))
          .run();
      }
      const id = targetId ?? newId();
      if (targetId === null) {
        tx.insert(partSupplier).values({ id, ...values }).run();
      } else {
        const result = tx.update(partSupplier).set(values)
          .where(and(eq(partSupplier.id, id), eq(partSupplier.partId, input.partId))).run();
        if (result.changes === 0) throw new NotFoundError("supplier", id);
      }
      writeAudit(tx, ctx, {
        entityTable: "part_supplier",
        entityId: id,
        action: targetId === null ? "created" : "updated",
        summary: `supplier ${input.supplierName} for part ${input.partId}`,
      });
      if (requestHash !== null) {
        const prefix = targetId === null ? SUPPLIER_CREATE_RECEIPT_PREFIX : SUPPLIER_EDIT_RECEIPT_PREFIX;
        tx.insert(idempotencyKey).values({
          key: `${prefix}${requestHash}`,
          userId: session.user.id,
          responseJson: JSON.stringify({ payloadHash, supplierId: id }),
          createdAtMs: nowMs(),
        }).run();
      }
      return id;
    }),
  );
  revalidateSupplies(input.partId);
  return { supplierId };
});

export const removeSupplier = action(removeSupplierInput, (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const result = tx.delete(partSupplier)
        .where(and(eq(partSupplier.id, input.supplierId), eq(partSupplier.partId, input.partId))).run();
      if (result.changes === 0) throw new NotFoundError("supplier", input.supplierId);
      writeAudit(tx, ctx, {
        entityTable: "part_supplier",
        entityId: input.supplierId,
        action: "deleted",
        summary: "supplier link removed",
      });
    }),
  );
  revalidateSupplies(input.partId);
  return { ok: true as const };
});

export const upsertLot = action(upsertLotInput, (input, session) => {
  const { db } = getDb();
  const lotId = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      return saveLot(tx, ctx, input);
    }),
  );
  revalidateSupplies(input.partId);
  return { lotId };
});

export const setPartArchived = action(archivePartInput, (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const row = getPart(tx, input.partId);
      tx.update(part)
        .set({
          archivedAtMs: input.archived ? nowMs() : null,
          updatedAtMs: nowMs(),
          updatedBy: ctx.actorUserId,
        })
        .where(eq(part.id, input.partId))
        .run();
      writeAudit(tx, ctx, {
        entityTable: "part",
        entityId: input.partId,
        action: "updated",
        summary: `part ${row.name} ${input.archived ? "archived" : "restored"}`,
        changes: { archived: [!input.archived, input.archived] },
      });
    }),
  );
  revalidateSupplies(input.partId);
  return { partId: input.partId };
});

/**
 * A tiny read exposed as an action so the new-part form can check a product code without a page
 * reload. Read-only, but still behind `action()` so it requires a session like everything else.
 */
export const findPartByProductCode = action(
  z.object({ manufacturer: z.string().trim().min(1), productCode: z.string().trim().min(1) }),
  async (input) => {
    const { db } = getDb();
    const row = db
      .select({ id: part.id, name: part.name })
      .from(part)
      .where(
        and(eq(part.manufacturer, input.manufacturer), eq(part.productCode, input.productCode)),
      )
      .get();
    return { existing: row ?? null };
  },
);
