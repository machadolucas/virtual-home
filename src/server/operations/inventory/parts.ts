import "server-only";

import { saveLot } from "./lot";
import { createHash } from "node:crypto";
import { revalidatePath } from "@/server/operations/core";
import { and, eq, inArray, isNull } from "drizzle-orm";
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
  PART_CREATE_RECEIPT_PREFIX,
  SUPPLIER_CREATE_RECEIPT_PREFIX,
  SUPPLIER_EDIT_RECEIPT_PREFIX,
} from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { getPart, writeAudit } from "@/domain/inventory";
import { changeShoppingRequest } from "@/domain/shoppingRequest";
import { isWholeUnit } from "@/features/inventory/units";
import { searchTerms } from "@/features/search/terms";
import { EVENT_TOPICS, publish } from "@/server/events/outbox";
import { defineOperation as action, type OperationActor } from "@/server/operations/core";
import { userContext } from "@/server/queries/settings/household";
import { quantityUses } from "@/server/queries/inventory/quantityUses";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import {
  archivePartInput,
  createPartInput,
  positiveMilli,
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

/** Editing a name must not force a decision about a legacy fraction. A change
 * of unit or counting mode gives both quantities new meaning, so check both. */
function assertWholeReorder(
  input: z.output<typeof createPartInput> | z.output<typeof updatePartInput>,
  before?: typeof part.$inferSelect,
) {
  if (input.trackingMode !== "discrete") return;
  const prior = before?.trackingMode === input.trackingMode && before.unit === input.unit ? before : undefined;
  const fieldErrors: Record<string, string[]> = {};
  for (const field of ["reorderThresholdMilli", "reorderTargetMilli"] as const) {
    const amount = input[field];
    if (amount == null || isWholeUnit(amount) || amount === prior?.[field]) continue;
    fieldErrors[field] = ["Enter a whole number or leave this blank."];
  }
  if (Object.keys(fieldErrors).length) {
    throw new ValidationError("reorder_requires_whole_units", "Use whole numbers for reordering.", { fieldErrors });
  }
}

function rejectFractionalPack(field: "suppliers" | "packQtyMilli"): never {
  const message = "Use a whole number for the pack size or leave it blank.";
  throw new ValidationError("pack_requires_whole_units", message, { fieldErrors: { [field]: [message] } });
}

// Match ux_part_product_code exactly, including archived supplies. A missing
// manufacturer or code does not identify a unique supply.
function savedProduct(db: Db, manufacturer: string, productCode: string) {
  return db.select({ id: part.id, name: part.name, archivedAtMs: part.archivedAtMs })
    .from(part).where(and(eq(part.manufacturer, manufacturer), eq(part.productCode, productCode))).get();
}

function assertProductAvailable(tx: Db, input: z.output<typeof createPartInput> | z.output<typeof updatePartInput>) {
  if (input.manufacturer == null || input.productCode == null) return;
  const found = savedProduct(tx, input.manufacturer, input.productCode);
  if (!found || ("partId" in input && found.id === input.partId)) return;
  throw new ConflictError("supply_product_exists", "This manufacturer and product code are already on file.", {
    partId: found.id, name: found.name, archived: found.archivedAtMs !== null,
  });
}

export const createPart = action(createPartInput, (input, session) => {
  const { partId } = savePart(input, session);
  return { partId };
});

const supplyRequest = {
  expectedAccountId: z.string().min(1).max(200),
  requestId: z.string().min(8).max(128),
};

// Use a single receipt namespace across entry points. A retry of one operation
// must never create a second supply through a different one.
function supplyReceipt(userId: string, requestId: string, payload: unknown) {
  return {
    key: PART_CREATE_RECEIPT_PREFIX + createHash("sha256").update(JSON.stringify([userId, requestId])).digest("hex"),
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  };
}

const supplyFromFormInput = createPartInput.omit({ idempotencyKey: true }).extend(supplyRequest).strict();

export const createSupplyFromForm = action(supplyFromFormInput, (draft, session) => {
  const { expectedAccountId, requestId, ...input } = draft;
  if (expectedAccountId !== session.user.id) throw new HttpError(403, "supply_account_changed");
  const { partId } = savePart(input, session, {
    ...supplyReceipt(session.user.id, requestId, ["form", input]), kind: "form",
  });
  return { partId };
});

const supplyForWorkInput = createPartInput.pick({ name: true, unit: true }).extend(supplyRequest).strict();

export const createSupplyForWork = action(supplyForWorkInput, (draft, session) => {
  if (draft.expectedAccountId !== session.user.id) throw new HttpError(403, "plan_supply_account_changed");
  return saveSimpleSupply(draft, session);
});

export const createSupplyForShopping = action(supplyForWorkInput.extend({ remainingMilli: positiveMilli }), (draft, session) => {
  if (draft.expectedAccountId !== session.user.id) throw new HttpError(403, "shopping_account_changed");
  return saveSimpleSupply(draft, session, draft.remainingMilli);
});

function saveSimpleSupply(draft: z.output<typeof supplyForWorkInput>, session: OperationActor, remainingMilli?: number) {
  const input = createPartInput.parse({
    name: draft.name, unit: draft.unit, trackingMode: draft.unit === "pcs" ? "discrete" : "measured",
  });
  // Keep the original work receipts valid and reject a retry under a different operation.
  const payload = remainingMilli === undefined ? [draft.name, draft.unit] : ["shopping", draft.name, draft.unit, remainingMilli];
  const receipt = supplyReceipt(session.user.id, draft.requestId, payload);
  return savePart(input, session, remainingMilli === undefined
    ? { ...receipt, kind: "work" } : { ...receipt, kind: "shopping", remainingMilli });
}

type SupplyReceipt = ReturnType<typeof supplyReceipt> &
  ({ kind: "form" | "work" } | { kind: "shopping"; remainingMilli: number });

function savePart(input: z.output<typeof createPartInput>, session: OperationActor, receipt?: SupplyReceipt) {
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
          if (saved.payloadHash !== receipt.payloadHash) {
            const code = receipt.kind === "form" ? "supply_request_conflict"
              : receipt.kind === "work" ? "plan_supply_request_conflict" : "shopping_request_conflict";
            throw new ConflictError(code, "This request already saved different supply details.");
          }
          // Only work needs to use a current unit in the next step. A confirmation
          // elsewhere must not restore later edits or re-open a received order.
          if (receipt.kind !== "work") return { partId: saved.partId, name: input.name, unit: input.unit };
          const current = getPart(tx, saved.partId);
          if (current.archivedAtMs !== null || current.unit !== input.unit) {
            throw new ConflictError("plan_supply_changed", "The saved supply’s unit or availability changed. Choose it again in Supplies.");
          }
          return { partId: current.id, name: current.name, unit: current.unit };
        }
        if (receipt.kind === "shopping") {
          const key = searchTerms(input.name).join(" ");
          const active = tx.select({ name: part.name }).from(part)
            .where(and(isNull(part.archivedAtMs), eq(part.stockMode, "stocked"))).all();
          if (active.some(row => searchTerms(row.name).join(" ") === key)) {
            throw new ConflictError("shopping_supply_exists", "Choose the existing supply or use a more specific name.");
          }
        }
      }
      assertProductAvailable(tx, input);
      assertWholeReorder(input);
      if (input.trackingMode === "discrete" && input.suppliers.some(row => !isWholeUnit(row.packQtyMilli ?? 0))) {
        rejectFractionalPack("suppliers");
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
      if (receipt?.kind === "shopping") {
        changeShoppingRequest(tx, ctx, getPart(tx, id), null, { remainingMilli: receipt.remainingMilli });
        publish(tx, [{ topic: EVENT_TOPICS.inventoryChanged, entityKey: id, payload: { partId: id }, atMs: at }]);
      }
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
      // Even before the first purchase, changing the unit could turn a saved kit
      // component or equipment amount from two litres into two pieces.
      const unitChanged = before.unit !== input.unit;
      const goingDiscrete =
        before.trackingMode !== "discrete" && input.trackingMode === "discrete";
      const stockMode = stockModeOf(input.isKit, input.stocked);
      if (unitChanged || goingDiscrete || stockMode !== before.stockMode) {
        const uses = quantityUses(tx, before.id);
        if (uses.hasHistory && unitChanged) {
          throw new ValidationError("unit_immutable_with_history", "Stock movements already use this unit.",
            { from: before.unit, to: input.unit });
        }
        if (uses.hasHistory && goingDiscrete) {
          throw new ValidationError("tracking_mode_immutable_with_history", "Stock movements prevent a switch to whole units.",
            { from: before.trackingMode, to: input.trackingMode });
        }
        if (uses.hasRequest && (unitChanged || stockMode === "not_stocked" || (goingDiscrete && uses.fractionalRequest))) {
          throw new ConflictError("part_has_shopping_request", "Clear the one-time shopping request before changing how this item is counted.");
        }
        if (unitChanged && uses.unit.length) {
          const message = `Keep ${before.unit} for amounts already used in ${uses.unit.join(", ")}.`;
          throw new ConflictError("unit_in_use", message, { uses: uses.unit, fieldErrors: { unit: [message] } });
        }
        if (goingDiscrete && uses.discrete.length) {
          const message = `Fractional amounts are recorded in ${uses.discrete.join(", ")}. Keep fractional counting.`;
          throw new ConflictError("tracking_mode_fractional_use", message,
            { uses: uses.discrete, fieldErrors: { trackingMode: [message] } });
        }
      }
      assertProductAvailable(tx, input);
      assertWholeReorder(input, before);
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
      const item = getPart(tx, input.partId);
      if (item.trackingMode === "discrete" && !isWholeUnit(values.packQtyMilli ?? 0)) {
        if (targetId === null) rejectFractionalPack("packQtyMilli");
        const saved = tx.select({ size: partSupplier.packQtyMilli }).from(partSupplier)
          .where(and(eq(partSupplier.id, targetId), eq(partSupplier.partId, input.partId))).get();
        if (!saved) throw new NotFoundError("supplier", targetId);
        if (saved.size !== values.packQtyMilli) rejectFractionalPack("packQtyMilli");
      }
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
  (input) => {
    const { db } = getDb();
    const row = savedProduct(db, input.manufacturer, input.productCode);
    return { existing: row ? { id: row.id, name: row.name } : null };
  },
);
