/**
 * Integration tests for the inventory action family.
 *
 * These go through the real `action()` wrapper, the real domain functions and the real migrations,
 * so what they prove is what the UI actually gets: the ledger stays append-only, a correction can
 * happen once, a stock take records a delta rather than a count, and every refusal comes back as a
 * code the screen can turn into a sentence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { addPurchaseInput, stockTakeInput } from "@/server/actions/inventory/schemas";

const mocks = vi.hoisted(() => ({
  userId: { current: null as string | null },
  revalidatePath: vi.fn(),
}));

// `server-only` is a build-time guard for the Next bundler; under Vitest its client entry throws.
vi.mock("server-only", () => ({}));

vi.mock("next/cache", () => ({
  revalidatePath: mocks.revalidatePath,
  revalidateTag: () => undefined,
}));

vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const;
  }
  return {
    UnauthorizedError,
    requireSession: async () => {
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "test-session" } };
    },
  };
});

import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  appAlert, assetConsumable, auditLog, completion, completionMaterial, conditionRule, eventOutbox, idempotencyKey,
  kitComponent, maintenanceOccurrence, maintenancePlan, part, partCompatibility, partLot, partSupplier, planMaterial,
  procedure, procedureMaterial, procedureVersion, shoppingRequest, stockTransaction, storagePlace,
} from "@/db/schema";
import { quantityUses } from "@/server/queries/inventory/quantityUses";
import { readShoppingList, shoppingListAsText } from "@/server/queries/inventory/shopping";
import { getPart, getStock, raiseNegativeStockAlert, recordTransaction } from "@/domain/inventory";
import { addDaysLocal, localDateOf } from "@/domain/time";
import { userContext } from "@/server/queries/settings/household";
import { runOperation } from "@/server/operations/core";
import { upsertSupplier as supplierOperation } from "@/server/operations/inventory/parts";
import { IDEMPOTENCY_RETENTION_MS, runHousekeeping } from "@/worker/jobs/housekeeping";
import { fakeClock } from "../../../helpers/clock";
import { seedUser } from "../../../helpers/db";
import {
  createPart,
  createSupplyFromForm,
  createSupplyForShopping,
  createSupplyForWork,
  findPartByProductCode,
  removeSupplier,
  setKitComponents,
  setPartArchived,
  updatePart,
  upsertLot,
  upsertSupplier,
} from "@/server/actions/inventory/parts";
import {
  addPurchase,
  recordUse,
  correctTransaction,
  explodeKit,
  setEstimate,
  setShoppingRequest,
  stockTake,
  undoExplode,
} from "@/server/actions/inventory/stock";
import {
  expectRefusal,
  makeWorld,
  seedAsset,
  seedKitComponent,
  seedPart,
  teardown,
  unwrap,
  type World,
} from "./actionSetup";

let world: World;

beforeEach(() => {
  world = makeWorld();
  mocks.userId.current = world.user.id;
});

afterEach(() => {
  mocks.userId.current = null;
  teardown(world);
});

describe("the session boundary", () => {
  it("refuses without a session, before touching the database", async () => {
    mocks.userId.current = null;
    const result = await addPurchase({ partId: "whatever", qtyMilli: 1000 });
    expect(expectRefusal(result)).toBe("unauthorized");
  });
});

describe("defining a supply while drafting work", () => {
  it("replays the committed catalog entry and protects its account, payload and reviewed unit", async () => {
    const db = world.handle.db;
    const draft = { name: "Synthetic cleaning fluid", unit: "l", expectedAccountId: world.user.id, requestId: "plan-supply-fixture" };
    const other = seedUser(world.handle, { username: "editor", name: "Other editor" });
    mocks.userId.current = other.id;
    expect(expectRefusal(await createSupplyForWork(draft))).toBe("plan_supply_account_changed");
    expect(db.select().from(part).all()).toHaveLength(0);
    mocks.userId.current = world.user.id;
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption after commit"); });
    expect(expectRefusal(await createSupplyForWork(draft))).toBe("internal");
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    const saved = unwrap(await createSupplyForWork(draft));
    expect(unwrap(await createSupplyForWork(draft))).toEqual(saved);
    expect(db.select().from(part).all()).toMatchObject([{ id: saved.partId, name: draft.name, unit: "l", trackingMode: "measured", createdBy: world.user.id }]);
    expect(db.select().from(auditLog).where(eq(auditLog.entityId, saved.partId)).all()).toHaveLength(1);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(db.select().from(shoppingRequest).all()).toHaveLength(0);
    expect(expectRefusal(await createSupplyForWork({ ...draft, name: "Different fluid" }))).toBe("plan_supply_request_conflict");
    expect(expectRefusal(await createSupplyForWork({ ...draft, unit: "ml" }))).toBe("plan_supply_request_conflict");
    writeTx(db, tx => tx.update(part).set({ unit: "ml" }).where(eq(part.id, saved.partId)).run());
    expect(expectRefusal(await createSupplyForWork(draft))).toBe("plan_supply_changed");
    writeTx(db, tx => tx.update(part).set({ unit: "l", archivedAtMs: Date.now() }).where(eq(part.id, saved.partId)).run());
    expect(expectRefusal(await createSupplyForWork(draft))).toBe("plan_supply_changed");

    mocks.userId.current = other.id;
    expect(expectRefusal(await createSupplyForWork(draft))).toBe("plan_supply_account_changed");
    const second = unwrap(await createSupplyForWork({ ...draft, expectedAccountId: other.id, name: "Synthetic seal", unit: "pcs" }));
    expect(second.partId).not.toBe(saved.partId);
    expect(getPart(db, second.partId)).toMatchObject({ trackingMode: "discrete", createdBy: other.id });
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
  });
});

describe("saving a full supply form", () => {
  it("confirms one kit and its supplier and fit after a lost reply, housekeeping and later edits", async () => {
    const db = world.handle.db;
    const componentPartId = seedPart(world);
    const assetId = seedAsset(world);
    const product = { manufacturer: "Fixture", productCode: "SET-1", isKit: true, trackingMode: "discrete", unit: "pcs" };
    const draft = {
      ...product, name: "Service kit", expectedAccountId: world.user.id, requestId: "form-create-fixture",
      components: [{ componentPartId, qtyMilli: 2000 }],
      suppliers: [{ supplierName: "Shop", isPreferred: true }],
      compatibility: [{ assetId, confidence: "confirmed" }],
    };
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption after commit"); });
    expect(expectRefusal(await createSupplyFromForm(draft))).toBe("internal");
    const row = db.select().from(part).where(eq(part.productCode, product.productCode)).get()!;
    unwrap(await updatePart({ ...product, partId: row.id, name: "Renamed kit" }));
    unwrap(await setPartArchived({ partId: row.id, archived: true }));
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    expect(unwrap(await createSupplyFromForm(draft))).toEqual({ partId: row.id });
    expect(expectRefusal(await createSupplyFromForm({ ...draft, suppliers: [] }))).toBe("supply_request_conflict");
    expect(expectRefusal(await createSupplyFromForm({ ...draft, components: [] }))).toBe("supply_request_conflict");
    expect(expectRefusal(await createSupplyFromForm({ ...draft, compatibility: [] }))).toBe("supply_request_conflict");
    expect(getPart(db, row.id)).toMatchObject({ name: "Renamed kit", archivedAtMs: expect.any(Number) });
    expect(db.select().from(part).all()).toHaveLength(2);
    expect(db.select().from(kitComponent).all()).toEqual([{ kitPartId: row.id, componentPartId, qtyMilli: 2000 }]);
    expect(db.select().from(partSupplier).all()).toMatchObject([{ partId: row.id, supplierName: "Shop" }]);
    expect(db.select().from(partCompatibility).all()).toMatchObject([{ partId: row.id, assetId }]);
    expect(db.select().from(auditLog).where(eq(auditLog.entityId, row.id)).all().filter(log => log.action === "created")).toHaveLength(1);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(db.select().from(shoppingRequest).all()).toHaveLength(0);
  });

  it("checks the original account and separates full forms from work, shopping and generic keys", async () => {
    const quick = { expectedAccountId: world.user.id, requestId: "supply-form-key", name: "Filter", unit: "pcs" };
    const draft = { ...quick, trackingMode: "discrete" };
    const other = seedUser(world.handle, { username: "editor", name: "Other editor" });
    mocks.userId.current = other.id;
    expect(expectRefusal(await createSupplyFromForm(draft))).toBe("supply_account_changed");
    mocks.userId.current = world.user.id;
    expect(expectRefusal(await createSupplyFromForm({ ...draft, idempotencyKey: quick.requestId }))).toBe("invalid_request");
    const saved = unwrap(await createSupplyFromForm(draft));
    expect(expectRefusal(await createSupplyForWork(quick))).toBe("plan_supply_request_conflict");
    expect(expectRefusal(await createSupplyForShopping({ ...quick, remainingMilli: 1000 }))).toBe("shopping_request_conflict");
    const work = { ...quick, requestId: "other-action-key" };
    unwrap(await createSupplyForWork(work));
    expect(expectRefusal(await createSupplyFromForm({ ...draft, requestId: work.requestId }))).toBe("supply_request_conflict");
    mocks.userId.current = other.id;
    expect(expectRefusal(await createSupplyFromForm(draft))).toBe("supply_account_changed");
    const second = unwrap(await createSupplyFromForm({ ...draft, expectedAccountId: other.id }));
    expect(second.partId).not.toBe(saved.partId);
    expect(world.handle.db.select().from(part).all()).toHaveLength(3);
  });

  it("rolls back the supply and audit if the receipt cannot be saved", async () => {
    const { db, sqlite } = world.handle;
    sqlite.exec(`CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON idempotency_key
      BEGIN SELECT RAISE(FAIL, 'fixture receipt failure'); END`);
    const draft = { name: "Filter", unit: "pcs", trackingMode: "discrete", expectedAccountId: world.user.id, requestId: "receipt-failure" };
    expect(expectRefusal(await createSupplyFromForm(draft))).toBe("internal");
    expect(db.select().from(part).all()).toHaveLength(0);
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    sqlite.exec("DROP TRIGGER fixture_receipt_failure");
    unwrap(await createSupplyFromForm(draft));
    expect(db.select().from(part).all()).toHaveLength(1);
  });

  it("identifies the exact product on create or edit and includes archived entries", async () => {
    const product = { manufacturer: "Fixture", productCode: "BOX-1" };
    const base = { name: "Box filter", unit: "pcs", trackingMode: "discrete" };
    const saved = unwrap(await createPart({ ...base, ...product }));
    const draft = { ...base, ...product, name: "New entry", requestId: "form-duplicate", expectedAccountId: world.user.id };
    const conflict = { ok: false, error: "supply_product_exists", details: { ...saved, name: base.name, archived: false } };
    expect(await createSupplyFromForm(draft)).toEqual(conflict);
    expect(unwrap(await findPartByProductCode(product))).toEqual({ existing: { id: saved.partId, name: base.name } });
    unwrap(await updatePart({ ...saved, ...product, ...base }));
    const other = unwrap(await createSupplyFromForm({ ...draft, manufacturer: "Another maker" }));
    expect(await updatePart({ ...other, ...product, ...base })).toEqual(conflict);
    expect(getPart(world.handle.db, other.partId).manufacturer).toBe("Another maker");
    unwrap(await setPartArchived({ ...saved, archived: true }));
    expect(await createPart({ ...base, ...product })).toEqual({ ...conflict, details: { ...conflict.details, archived: true } });
    unwrap(await createPart({ ...base, ...product, productCode: "box-1" }));
    unwrap(await createPart({ ...base, productCode: product.productCode }));
    unwrap(await createPart({ ...base, productCode: product.productCode }));
  });
});

describe("createPart", () => {
  it("creates a part with no stock", async () => {
    const { partId } = unwrap(
      await createPart({
        name: "Softener salt",
        trackingMode: "measured",
        unit: "kg",
        reorderThresholdMilli: 10_000,
        reorderTargetMilli: 25_000,
        defaultStoragePlaceId: world.storagePlaceId,
      }),
    );
    const row = world.handle.db.select().from(part).where(eq(part.id, partId)).get();
    expect(row?.name).toBe("Softener salt");
    expect(row?.stockMode).toBe("stocked");
    // Defining an item is not the same as having any of it.
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(0);
  });

  it("rejects repeated equipment IDs before creation and keeps possible fits separate from amounts", async () => {
    const db = world.handle.db;
    const first = seedAsset(world, { name: "Fixture unit" });
    const second = seedAsset(world, { name: "Fixture unit" });
    const draft = { name: "Fixture filter", unit: "pcs", trackingMode: "discrete" };
    const fit = { assetId: first, confidence: "likely" };
    expect(await createPart({
      ...draft, compatibility: [fit, { ...fit, assetModelName: "Model A", confidence: "confirmed" }],
    })).toMatchObject({
      ok: false, error: "duplicate_compatible_equipment",
      details: { assetId: first, fieldErrors: { compatibility: [expect.stringContaining("List each unit once")] } },
    });
    expect(db.select().from(part).all()).toHaveLength(0);
    const model = { assetModelName: "Model A", confidence: "unverified" };
    const { partId } = unwrap(await createPart({
      ...draft, compatibility: [
        fit, { ...fit, assetId: second },
        { ...model, manufacturer: "Maker A" }, { ...model, manufacturer: "Maker B" },
      ],
    }));
    expect(db.select().from(partCompatibility).where(eq(partCompatibility.partId, partId)).all()).toHaveLength(4);
    expect(db.select().from(assetConsumable).where(eq(assetConsumable.partId, partId)).all()).toHaveLength(0);
  });

  it("rejects fractional reorder fields and nested packs only for whole-unit supplies", async () => {
    const discrete = { name: "Box filter", trackingMode: "discrete", unit: "pcs" };
    const fractions = { reorderThresholdMilli: 500, reorderTargetMilli: 1250 };
    const suppliers = [{ supplierName: "Shop", packQtyMilli: 250 }];
    expect(await createPart({ ...discrete, ...fractions })).toMatchObject({
      ok: false, error: "reorder_requires_whole_units",
      details: { fieldErrors: { reorderThresholdMilli: [expect.any(String)], reorderTargetMilli: [expect.any(String)] } },
    });
    expect(await createPart({ ...discrete, suppliers })).toMatchObject({
      ok: false, error: "pack_requires_whole_units", details: { fieldErrors: { suppliers: [expect.any(String)] } },
    });
    expect(world.handle.db.select().from(part).all()).toHaveLength(0);
    const { partId } = unwrap(await createPart({ name: "Cleaner", unit: "l", trackingMode: "measured", ...fractions, suppliers }));
    const list = readShoppingList(world.handle.db, { today: "2026-06-10", horizonDays: 30 });
    expect(list.groups[0]?.lines[0]).toMatchObject({ partId, packQtyMilli: 250, packsNeeded: 5 });
  });

  it("refuses a reorder target below the threshold", async () => {
    const result = await createPart({
      name: "Bad thresholds",
      trackingMode: "discrete",
      unit: "pcs",
      reorderThresholdMilli: 5000,
      reorderTargetMilli: 1000,
    });
    expect(expectRefusal(result)).toBe("reorder_target_below_threshold");
  });

  it("refuses a parts list on something that is not a kit", async () => {
    const componentId = seedPart(world, { name: "Filter" });
    const result = await createPart({
      name: "Not a kit",
      trackingMode: "discrete",
      unit: "pcs",
      components: [{ componentPartId: componentId, qtyMilli: 1000 }],
    });
    expect(expectRefusal(result)).toBe("components_on_non_kit");
  });

  it("creates a kit with its contents and its supplier", async () => {
    const componentId = seedPart(world, { name: "Filter" });
    const { partId } = unwrap(
      await createPart({
        name: "Annual filter kit",
        trackingMode: "discrete",
        unit: "pcs",
        isKit: true,
        components: [{ componentPartId: componentId, qtyMilli: 2000 }],
        suppliers: [{ supplierName: "Motonet", isPreferred: true, url: "https://example.test/x" }],
      }),
    );
    const suppliers = world.handle.db
      .select()
      .from(partSupplier)
      .where(eq(partSupplier.partId, partId))
      .all();
    expect(suppliers).toHaveLength(1);
    expect(suppliers[0]?.isPreferred).toBe(true);
  });

  it("replays instead of writing twice when the same idempotency key is used", async () => {
    const key = "form-instance-0000001";
    const first = unwrap(
      await createPart({
        name: "Once only",
        trackingMode: "discrete",
        unit: "pcs",
        idempotencyKey: key,
      }),
    );
    const second = unwrap(
      await createPart({
        name: "Once only",
        trackingMode: "discrete",
        unit: "pcs",
        idempotencyKey: key,
      }),
    );
    expect(second.partId).toBe(first.partId);
    expect(world.handle.db.select().from(part).all()).toHaveLength(1);
  });
});

describe("the idempotency key across two real submits", () => {
  /**
   * The client contract this protects, from `useAction` in `features/settings/actionClient.ts` and
   * `features/maintenance/useAction.ts`: a key covers one submit **and its retries**, and is
   * replaced after a success.
   *
   * Both halves matter, and only together. Reusing the key is what makes a double-click harmless;
   * rotating it is what makes the *second* purchase from a dialog that is still mounted a real
   * second ledger row instead of a replay that writes nothing and toasts the first movement's
   * quantity back at the user.
   */
  it("replays the retry of one submit and writes the next one", async () => {
    const partId = seedPart(world);
    const firstSubmit = "form-submit-0000001";

    const first = unwrap(await addPurchase({ partId, qtyMilli: 2000, idempotencyKey: firstSubmit }));
    // The retry: same key, because the first attempt may have committed with the response lost.
    const retry = unwrap(await addPurchase({ partId, qtyMilli: 2000, idempotencyKey: firstSubmit }));
    expect(retry.transactionId).toBe(first.transactionId);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2000);

    // A second, deliberate purchase from the same still-mounted dialog: a rotated key, a real row.
    const secondSubmit = "form-submit-0000002";
    const second = unwrap(
      await addPurchase({ partId, qtyMilli: 3000, idempotencyKey: secondSubmit }),
    );
    expect(second.transactionId).not.toBe(first.transactionId);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(5000);
    expect(
      world.handle.db
        .select()
        .from(stockTransaction)
        .where(eq(stockTransaction.partId, partId))
        .all(),
    ).toHaveLength(2);
  });
});

describe("updatePart", () => {
  const fields = (over: Record<string, unknown> = {}) => ({
    name: "HEPA filter F7",
    trackingMode: "measured" as const,
    unit: "l" as const,
    isKit: false,
    stocked: true,
    tracksLots: false,
    ...over,
  });

  it("lets the unit be corrected before any quantities depend on it", async () => {
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    const assetId = seedAsset(world);
    writeTx(world.handle.db, tx => {
      tx.insert(partCompatibility).values({ id: newId(), assetId, partId, confidence: "confirmed" }).run();
      tx.insert(partSupplier).values({ id: newId(), partId, supplierName: "Local shop" }).run();
      tx.insert(partLot).values({ id: newId(), partId, label: "No size", createdAtMs: 1, updatedAtMs: 1 }).run();
    });
    expect(quantityUses(world.handle.db, partId)).toMatchObject({ unit: [], discrete: [] });
    unwrap(await updatePart({ ...fields({ unit: "kg" }), partId }));
    expect(world.handle.db.select().from(part).where(eq(part.id, partId)).get()?.unit).toBe("kg");
  });

  it("protects the units and fractions of saved quantities even before the first purchase", async () => {
    const db = world.handle.db;
    const measured = () => seedPart(world, { trackingMode: "measured", unit: "l" });
    const equipment = measured(), plan = measured(), guide = measured(), pack = measured(), lot = measured();
    const component = measured(), fallback = measured();
    const assetId = seedAsset(world);
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    seedKitComponent(world, seedPart(world, { isKit: true }), component, 125);
    writeTx(db, tx => {
      tx.insert(assetConsumable).values([
        { id: newId(), partId: equipment, assetId, role: "fluid", qtyMilli: 2000 },
        { id: newId(), partId: equipment, assetId, role: "other", qtyMilli: 750 },
      ]).run();
      const planId = newId();
      tx.insert(maintenancePlan).values({ id: planId, title: "Check fluid", assetId, assignmentMode: "shared",
        scheduleKind: "one_off", recurrenceJson: '{"v":1,"kind":"one_off"}', ...audit }).run();
      tx.insert(planMaterial).values({ id: newId(), planId, partId: plan, qtyMilli: 1500, isRequired: false }).run();
      const procedureId = newId(), versionId = newId();
      tx.insert(procedure).values({ id: procedureId, title: "Check fluid", slug: "check-fluid", ...audit }).run();
      tx.insert(procedureVersion).values({ id: versionId, procedureId, version: 1, status: "superseded", ...audit }).run();
      tx.insert(procedureMaterial).values({ id: newId(), versionId, partId: guide, qtyMilli: 500 }).run();
      tx.insert(partSupplier).values({ id: newId(), partId: pack, supplierName: "Shop", packQtyMilli: 350 }).run();
      tx.insert(partLot).values({ id: newId(), partId: lot, label: "Bottle", initialQtyMilli: 1750, ...audit }).run();
      tx.insert(conditionRule).values({ id: newId(), name: "Sensor", kind: "low_battery", scope: "asset",
        assetId, defaultPartId: fallback, titleTemplate: "Change battery", ...audit }).run();
    });
    for (const [partId, use] of [
      [equipment, "equipment"], [plan, "maintenance plans"], [guide, "procedure versions"],
      [pack, "supplier packs"], [lot, "lot sizes"], [component, "kit contents"], [fallback, "condition rules"],
    ] as const) {
      expect(await updatePart({ ...fields({ unit: "kg" }), partId })).toMatchObject({
        ok: false, error: "unit_in_use", details: { uses: [use], fieldErrors: { unit: [expect.stringContaining(use)] } },
      });
      if (partId !== fallback) {
        expect(await updatePart({ ...fields({ trackingMode: "discrete" }), partId })).toMatchObject({
          ok: false, error: "tracking_mode_fractional_use", details: { uses: [use] },
        });
      }
      expect(getPart(db, partId)).toMatchObject({ trackingMode: "measured", unit: "l" });
    }
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
    // Implicit one-unit defaults permit whole counting. Other edits stay available.
    unwrap(await updatePart({ ...fields({ trackingMode: "discrete" }), partId: fallback }));
    unwrap(await updatePart({ ...fields({ name: "Renamed" }), partId: equipment }));
    expect(getPart(db, equipment).name).toBe("Renamed");
    writeTx(db, tx => tx.update(assetConsumable).set({ qtyMilli: 1000 }).where(eq(assetConsumable.partId, equipment)).run());
    unwrap(await updatePart({ ...fields({ trackingMode: "discrete" }), partId: equipment }));
  });

  it("protects expected, actual and shortfall amounts on work recorded without a debit", async () => {
    const db = world.handle.db;
    const parts = [0, 1, 2, 3].map(() => seedPart(world, { trackingMode: "measured", unit: "l" }));
    const occurrenceId = newId(), completionId = newId();
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    const day = "2026-03-10";
    writeTx(db, tx => {
      tx.insert(maintenanceOccurrence).values({ id: occurrenceId, source: "manual", locationId: world.locationId,
        title: "Clean", dueDate: day, originalDueDate: day, assignmentMode: "shared", ...audit }).run();
      tx.insert(completion).values({ id: completionId, requestId: newId(), occurrenceId, completedAtMs: 1,
        completedLocalDate: day, performedByUserId: world.user.id, ...audit }).run();
      tx.update(maintenanceOccurrence).set({ completionId, status: "completed", closedAtMs: 1 })
        .where(eq(maintenanceOccurrence.id, occurrenceId)).run();
      parts.forEach((partId, i) => tx.insert(completionMaterial).values({
        id: newId(), completionId, partId, expectedQtyMilli: i === 0 ? 500 : null,
        actualQtyMilli: i === 1 ? 250 : 1000, shortfallMilli: i === 2 ? 750 : 0, resolution: "discrepancy_noted",
      }).run());
    });
    for (const [i, partId] of parts.entries()) {
      expect(quantityUses(db, partId)).toMatchObject({
        unit: ["completed work"], discrete: i === 3 ? [] : ["completed work"],
      });
      expect(expectRefusal(await updatePart({ ...fields({ unit: "ml" }), partId }))).toBe("unit_in_use");
      const result = await updatePart({ ...fields({ trackingMode: "discrete" }), partId });
      if (i === 3) unwrap(result);
      else expect(expectRefusal(result)).toBe("tracking_mode_fractional_use");
    }
  });

  it("preserves legacy whole-unit settings on unrelated edits and lets each be corrected independently", async () => {
    const legacy = { reorderThresholdMilli: 500, reorderTargetMilli: 1500 };
    const partId = seedPart(world, legacy);
    const input = { ...fields(), ...legacy, partId, name: "Renamed filter", unit: "pcs", trackingMode: "discrete" };
    unwrap(await updatePart(input));
    expect(getPart(world.handle.db, partId)).toMatchObject({ name: input.name, ...legacy });
    expect(expectRefusal(await updatePart({ ...input, unit: "kg" }))).toBe("reorder_requires_whole_units");
    expect(expectRefusal(await updatePart({ ...input, reorderThresholdMilli: 600 }))).toBe("reorder_requires_whole_units");
    const corrected = { ...input, reorderThresholdMilli: 1000 };
    unwrap(await updatePart(corrected));
    expect(expectRefusal(await updatePart({ ...corrected, reorderTargetMilli: 1250 }))).toBe("reorder_requires_whole_units");
    expect(getPart(world.handle.db, partId)).toMatchObject({ reorderThresholdMilli: 1000, reorderTargetMilli: 1500 });
    unwrap(await updatePart({ ...corrected, reorderTargetMilli: null }));
    expect(getPart(world.handle.db, partId).reorderTargetMilli).toBeNull();
  });

  it("allows correcting fractional reorder settings in the same edit when switching to whole counting", async () => {
    const partId = seedPart(world, { trackingMode: "measured", unit: "l", reorderThresholdMilli: 500 });
    const input = { ...fields({ trackingMode: "discrete" }), partId };
    expect(await updatePart({ ...input, reorderThresholdMilli: 500, reorderTargetMilli: 1500 })).toMatchObject({
      ok: false, error: "reorder_requires_whole_units",
      details: { fieldErrors: { reorderThresholdMilli: [expect.any(String)], reorderTargetMilli: [expect.any(String)] } },
    });
    unwrap(await updatePart({ ...input, reorderThresholdMilli: 1000, reorderTargetMilli: 2000 }));
    expect(getPart(world.handle.db, partId)).toMatchObject({ trackingMode: "discrete", reorderTargetMilli: 2000 });
  });

  it("refuses a unit change once a movement exists", async () => {
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    unwrap(await addPurchase({ partId, qtyMilli: 750 }));
    // 750 means "0.75 l" only because the part says litres. Letting the unit move would turn the
    // same stored integer into 0.75 kg without touching a single ledger row.
    const result = await updatePart({ ...fields({ unit: "kg" }), partId });
    expect(expectRefusal(result)).toBe("unit_immutable_with_history");
    expect(world.handle.db.select().from(part).where(eq(part.id, partId)).get()?.unit).toBe("l");
  });

  it("refuses becoming whole-units-only once a movement exists", async () => {
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    unwrap(await addPurchase({ partId, qtyMilli: 750 }));
    const result = await updatePart({ ...fields({ trackingMode: "discrete" }), partId });
    expect(expectRefusal(result)).toBe("tracking_mode_immutable_with_history");
  });

  it("still allows the other fields to be edited on a part with history", async () => {
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    unwrap(await addPurchase({ partId, qtyMilli: 750 }));
    unwrap(await updatePart({ ...fields({ name: "HEPA filter F7, 46 mm" }), partId }));
    expect(world.handle.db.select().from(part).where(eq(part.id, partId)).get()?.name).toBe(
      "HEPA filter F7, 46 mm",
    );
  });
});

describe("reviewed inventory quantities", () => {
  const measured = { unit: "l", trackingMode: "measured" } as const;
  const counted = { unit: "pcs", trackingMode: "discrete" } as const;

  it.each([
    { unit: "kg", trackingMode: "measured" },
    { unit: "l", trackingMode: "estimated" },
  ] as const)("refuses all four first writes after changing litres to $trackingMode $unit", async current => {
    const { db } = world.handle;
    const partId = seedPart(world, { ...measured, tracksLots: true });
    const review = { partId, expectedAccountId: world.user.id, expectedQuantity: measured };
    unwrap(await updatePart({ partId, name: "Fluid", ...current, tracksLots: true }));
    const conflict = { ok: false, error: "supply_counting_changed", details: current };
    expect(await setShoppingRequest({ ...review, remainingMilli: 1000, expectedVersion: null, requestId: "stale-request" }))
      .toMatchObject(conflict);
    expect(await addPurchase({ ...review, qtyMilli: 1000, newLot: { label: "New bottle", initialQtyMilli: 1000 },
      requestId: "stale-arrival" })).toMatchObject(conflict);
    expect(await recordUse({ ...review, qtyMilli: 1000, requestId: "stale-consumption" })).toMatchObject(conflict);
    expect(await stockTake({ ...review, countedMilli: 0, expectedBalanceMilli: 0, idempotencyKey: "stale-count" }))
      .toMatchObject(conflict);
    expect(db.select().from(partLot).all()).toHaveLength(0);
    expect(db.select().from(shoppingRequest).all()).toHaveLength(0);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(db.select().from(appAlert).all()).toHaveLength(0);
    expect(db.select().from(auditLog).where(eq(auditLog.action, "stock_counted")).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
  });

  it("replays saved submissions before checking today's counting mode and binds shopping receipts to the review", async () => {
    const partId = seedPart(world, counted);
    const review = { partId, expectedAccountId: world.user.id, expectedQuantity: counted };
    const request = { ...review, remainingMilli: 2000, expectedVersion: null, requestId: "review-request" };
    const first = unwrap(await setShoppingRequest(request));
    const delivery = { ...review, qtyMilli: 2000, shoppingRequestVersion: first.version, requestId: "review-delivery" };
    const received = unwrap(await addPurchase(delivery));
    const use = { ...review, qtyMilli: 1000, requestId: "review-consumption" };
    const used = unwrap(await recordUse(use));
    const count = { ...review, countedMilli: 2000, expectedBalanceMilli: 1000, idempotencyKey: "review-stock-count" };
    const adjusted = unwrap(await stockTake(count));
    const changed = { ...counted, trackingMode: "measured" };
    unwrap(await updatePart({ partId, name: "Recounted item", ...changed }));
    expect(unwrap(await setShoppingRequest(request))).toEqual(first);
    expect(unwrap(await addPurchase(delivery))).toEqual(received);
    expect(unwrap(await recordUse(use))).toEqual(used);
    expect(unwrap(await stockTake(count))).toEqual(adjusted);
    for (const expectedQuantity of [changed, undefined]) {
      expect(expectRefusal(await setShoppingRequest({ ...request, expectedQuantity }))).toBe("shopping_request_conflict");
      expect(expectRefusal(await addPurchase({ ...delivery, expectedQuantity }))).toBe("purchase_request_conflict");
    }
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(3);
    expect(world.handle.db.select().from(shoppingRequest).all()).toHaveLength(0);
  });

  it("checks the counting mode before a partial arrival changes an outstanding request", async () => {
    const partId = seedPart(world, counted);
    const review = { partId, expectedAccountId: world.user.id, expectedQuantity: counted };
    const requested = unwrap(await setShoppingRequest({
      ...review, remainingMilli: 2000, expectedVersion: null, requestId: "before-change-request",
    }));
    const changed = { ...counted, trackingMode: "measured" };
    unwrap(await updatePart({ partId, name: "Changed supply", ...changed }));
    const delivery = { ...review, qtyMilli: 1000, shoppingRequestVersion: requested.version, requestId: "before-change-delivery" };
    expect(expectRefusal(await addPurchase(delivery))).toBe("supply_counting_changed");
    expect(world.handle.db.select().from(shoppingRequest).get()).toMatchObject(requested);
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(0);
    unwrap(await addPurchase({ ...delivery, expectedQuantity: changed }));
    expect(world.handle.db.select().from(shoppingRequest).get()?.remainingMilli).toBe(1000);
  });

  it("refuses a first count or use after a household account switch", async () => {
    const partId = seedPart(world);
    const review = { partId, expectedAccountId: world.user.id, expectedQuantity: counted };
    mocks.userId.current = seedUser(world.handle, { username: "other-counter", name: "Other counter" }).id;
    expect(expectRefusal(await recordUse({ ...review, qtyMilli: 1000, requestId: "cross-user-use" }))).toBe("shopping_account_changed");
    expect(expectRefusal(await stockTake({ ...review, countedMilli: 1000, idempotencyKey: "cross-user-count" })))
      .toBe("shopping_account_changed");
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(0);
  });

  it("requires a complete review when supplied and keeps older clients and MCP inputs valid", async () => {
    const partId = seedPart(world);
    for (const expectedQuantity of [null, { unit: "pcs" }, { trackingMode: "discrete" },
      { ...counted, unit: "box" }, { ...counted, trackingMode: "box" }, { ...counted, extra: true }]) {
      expect(expectRefusal(await addPurchase({ partId, qtyMilli: 1000, expectedQuantity }))).toBe("invalid_request");
    }
    for (const [schema, input] of [[addPurchaseInput, { partId, qtyMilli: 1000 }],
      [stockTakeInput, { partId, countedMilli: 1000 }]] as const) {
      const strict = schema.strict();
      expect(strict.safeParse(input).success).toBe(true);
      expect(strict.safeParse({ ...input, expectedQuantity: counted }).success).toBe(true);
      expect(z.toJSONSchema(strict, { io: "input", unrepresentable: "any" })).toMatchObject({
        properties: { expectedQuantity: { type: "object", additionalProperties: false,
          required: expect.arrayContaining(["unit", "trackingMode"]) } },
      });
    }
    unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    expect(unwrap(await stockTake({ partId, countedMilli: 1000 })).matched).toBe(true);
  });
});

describe("addPurchase", () => {
  it("creates a received lot and movement once after a lost response and binds the lot details to replay", async () => {
    const partId = seedPart(world, { tracksLots: true, trackingMode: "estimated", unit: "l" });
    const newLot = { label: "Sealed bottle", expiresOn: "2028-03-31", initialQtyMilli: 2000 };
    const request = { partId, qtyMilli: 1500, newLot, occurredOn: "2025-02-14", storagePlaceId: world.storagePlaceId, requestId: "new-lot-receipt" };
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption"); });
    expect(expectRefusal(await addPurchase(request))).toBe("internal");
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    const replay = unwrap(await addPurchase(request));
    const db = world.handle.db;
    const lots = db.select().from(partLot).where(eq(partLot.partId, partId)).all();
    expect(lots).toEqual([expect.objectContaining({ ...newLot, purchasedOn: "2025-02-14", storagePlaceId: world.storagePlaceId, isOpen: false })]);
    expect(db.select().from(stockTransaction).where(eq(stockTransaction.partId, partId)).all())
      .toEqual([expect.objectContaining({ id: replay.transactionId, lotId: lots[0]!.id, qtyMilli: 1500, occurredLocalDate: lots[0]!.purchasedOn })]);
    expect(expectRefusal(await addPurchase({ ...request, newLot: { ...newLot, expiresOn: "2029-01-01" } }))).toBe("purchase_request_conflict");
    const duplicate = await addPurchase({ ...request, requestId: "another-new-lot-receipt" });
    expect(duplicate).toMatchObject({ ok: false, error: "lot_label_in_use", details: { id: lots[0]!.id } });
    expect(getStock(db, partId).onHandMilli).toBe(1500);
  });

  it("uses the same household date for a new lot and its movement when no arrival date is entered", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-31T23:30:00Z"));
    try {
      const result = unwrap(await addPurchase({ partId, qtyMilli: 1000, requestId: "undated-receipt-lot", newLot: { label: "February batch" } }));
      const row = world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.id, result.transactionId)).get()!;
      expect(row.occurredLocalDate).toBe("2026-02-01");
      expect(world.handle.db.select().from(partLot).where(eq(partLot.id, row.lotId!)).get()?.purchasedOn).toBe(row.occurredLocalDate);
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves no lot or receipt when the movement fails, and supports a corrected retry", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const request = { partId, qtyMilli: 1000, requestId: "new-lot-rollback", newLot: { label: "Batch 42" } };
    world.handle.sqlite.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON stock_transaction BEGIN SELECT RAISE(ABORT, 'fixture stock failure'); END");
    expect(expectRefusal(await addPurchase(request))).toBe("internal");
    world.handle.sqlite.exec("DROP TRIGGER reject_receipt");
    expect(expectRefusal(await addPurchase({ ...request, occurredOn: "2026-02-31" }))).toBe("invalid_local_date");
    expect(world.handle.db.select().from(partLot).all()).toHaveLength(0);
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(expectRefusal(await addPurchase({ ...request, lotId: "other-lot" }))).toBe("receipt_lot_choice");
    expect(expectRefusal(await addPurchase({ ...request, partId: seedPart(world) }))).toBe("part_does_not_track_lots");
    expect(expectRefusal(await addPurchase({ ...request, partId: seedPart(world, { tracksLots: true, trackingMode: "estimated" }) }))).toBe("lot_initial_qty_missing");
    expect(expectRefusal(await addPurchase({ ...request, newLot: { ...request.newLot, expiresOn: "2028-02-31" } }))).toBe("invalid_request");
    unwrap(await addPurchase(request));
    expect(world.handle.db.select().from(partLot).all()).toHaveLength(1);
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(1);
  });

  it.each(["requestId", "idempotencyKey"])("confirms one delivery after post-commit invalidation fails (%s)", async (key) => {
    const partId = seedPart(world);
    const request = { partId, qtyMilli: 2000, [key]: "unconfirmed-purchase" };
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption"); });
    expect(expectRefusal(await addPurchase(request))).toBe("internal");
    const committed = world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.partId, partId)).all();
    expect(committed).toHaveLength(1);

    // An open dialog may retry after the ordinary one-day browser receipt retention.
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    expect(unwrap(await addPurchase(request))).toEqual({ transactionId: committed[0]!.id, qtyMilli: 2000 });
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2000);
  });

  it("binds a purchase to the member and the submitted delivery details", async () => {
    const partId = seedPart(world);
    const request = { partId, qtyMilli: 1000, requestId: "shared-purchase-request" };
    const [first, retry] = await Promise.all([addPurchase(request), addPurchase(request)]);
    expect(unwrap(retry)).toEqual(unwrap(first));
    expect(expectRefusal(await addPurchase({ ...request, qtyMilli: 2000 }))).toBe("purchase_request_conflict");
    const other = seedUser(world.handle, { username: "other-purchaser", name: "Other member" });
    mocks.userId.current = other.id;
    const second = unwrap(await addPurchase(request));
    expect(second.transactionId).not.toBe(unwrap(first).transactionId);
    expect(unwrap(await addPurchase(request))).toEqual(second);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2000);
  });

  it("keeps the reviewed shelf or empty location even if the default changes before recording and replay", async () => {
    const shelfA = world.storagePlaceId;
    const shelfB = "receipt-storage-b";
    const withShelf = seedPart(world);
    const withoutShelf = seedPart(world);
    writeTx(world.handle.db, (tx) => {
      tx.insert(storagePlace).values({
        id: shelfB, name: "Receipt shelf B", locationId: world.locationId, createdAtMs: 1, updatedAtMs: 1,
      }).run();
      tx.update(part).set({ defaultStoragePlaceId: shelfA }).where(eq(part.id, withShelf)).run();
    });
    const exactShelf = { partId: withShelf, qtyMilli: 1000, storagePlaceId: shelfA, requestId: "reviewed-shelf-receipt" };
    const exactEmpty = { partId: withoutShelf, qtyMilli: 1000, storagePlaceId: null, leaveStorageUnset: true as const, requestId: "reviewed-empty-receipt" };

    writeTx(world.handle.db, tx => tx.update(part).set({ defaultStoragePlaceId: shelfB }).run());
    const savedShelf = unwrap(await addPurchase(exactShelf));
    const savedEmpty = unwrap(await addPurchase(exactEmpty));
    const legacy = unwrap(await addPurchase({ partId: withoutShelf, qtyMilli: 1000, storagePlaceId: null }));
    const destination = (transactionId: string) =>
      world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.id, transactionId)).get()?.storagePlaceId;
    expect(destination(savedShelf.transactionId)).toBe(shelfA);
    expect(destination(savedEmpty.transactionId)).toBeNull();
    expect(destination(legacy.transactionId)).toBe(shelfB);

    writeTx(world.handle.db, tx => tx.update(part).set({ defaultStoragePlaceId: shelfA }).run());
    expect(unwrap(await addPurchase(exactShelf))).toEqual(savedShelf);
    expect(unwrap(await addPurchase(exactEmpty))).toEqual(savedEmpty);
    expect(expectRefusal(await addPurchase({ ...exactEmpty, leaveStorageUnset: undefined }))).toBe("purchase_request_conflict");
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(3);
  });

  it("refuses a receipt's explicitly specified shelf if it has been deleted", async () => {
    const partId = seedPart(world);
    writeTx(world.handle.db, tx => tx.delete(storagePlace).where(eq(storagePlace.id, world.storagePlaceId)).run());
    expect(await addPurchase({ partId, qtyMilli: 1000, storagePlaceId: world.storagePlaceId })).toMatchObject({
      ok: false, error: "not_found", details: { entity: "storage_place", id: world.storagePlaceId },
    });
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(0);
  });

  it("appends to the ledger and moves the balance", async () => {
    const partId = seedPart(world);
    const { transactionId } = unwrap(
      await addPurchase({ partId, qtyMilli: 2000, storagePlaceId: world.storagePlaceId }),
    );
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2000);
    const row = world.handle.db
      .select()
      .from(stockTransaction)
      .where(eq(stockTransaction.id, transactionId))
      .get();
    expect(row?.kind).toBe("purchase");
    expect(row?.createdBy).toBe(world.user.id);
  });

  it("refuses a fractional amount for an item counted in whole units", async () => {
    const partId = seedPart(world, { trackingMode: "discrete" });
    expect(expectRefusal(await addPurchase({ partId, qtyMilli: 1500 }))).toBe(
      "qty_not_whole_unit",
    );
  });

  it("accepts a fractional amount for a measured item", async () => {
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    unwrap(await addPurchase({ partId, qtyMilli: 750 }));
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(750);
  });

  it("records a backdated arrival on the day it happened", async () => {
    const partId = seedPart(world);
    const { transactionId } = unwrap(
      await addPurchase({ partId, qtyMilli: 1000, occurredOn: "2026-03-03" }),
    );
    const row = world.handle.db
      .select()
      .from(stockTransaction)
      .where(eq(stockTransaction.id, transactionId))
      .get();
    expect(row?.occurredLocalDate).toBe("2026-03-03");
  });

  it("refuses an unknown part with the domain's own code", async () => {
    expect(expectRefusal(await addPurchase({ partId: "nope", qtyMilli: 1000 }))).toBe("not_found");
  });
});

describe("recordUse", () => {
  it("raises one visible shortage for a used lot even when another lot still has stock", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const taken = unwrap(await upsertLot({ partId, label: "Use fixture" }));
    unwrap(await addPurchase({ partId, qtyMilli: 4000 }));
    const input = { partId, lotId: taken.lotId, qtyMilli: 1000, requestId: "fixture-empty-lot" };
    unwrap(await recordUse(input));
    unwrap(await recordUse(input));
    const alerts = world.handle.db.select().from(appAlert).where(eq(appAlert.entityId, partId)).all();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "negative_stock", seenCount: 1, body: expect.stringContaining("lot “Use fixture” at -1 pcs") });
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(3000);
  });

  it("replays exactly one unlinked use per member and preserves later purchases", async () => {
    const partId = seedPart(world);
    const input = { partId, qtyMilli: 2000, requestId: "fixture-shelf-use", notes: "Changed a fixture battery" };
    unwrap(await addPurchase({ partId, qtyMilli: 5000 }));
    const first = unwrap(await recordUse(input));
    unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    expect(unwrap(await recordUse(input))).toEqual(first);
    expect(expectRefusal(await recordUse({ ...input, qtyMilli: 1000 }))).toBe("stock_use_request_changed");
    const second = seedUser(world.handle, { username: "fixture-peer", name: "Fixture peer" });
    mocks.userId.current = second.id;
    expect(unwrap(await recordUse(input)).transactionId).not.toBe(first.transactionId);
    const rows = world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.kind, "consumption")).all();
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ qtyMilli: -2000, occurrenceId: null, completionId: null, notes: input.notes });
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2000);
    expect(expectRefusal(await recordUse({ ...input, qtyMilli: 250, requestId: "fixture-use-fraction" }))).toBe("qty_not_whole_unit");
  });
});

describe("stockTake", () => {
  it("counts shared stock once from installed equipment and protects the reviewed link", async () => {
    const { db } = world.handle;
    const partId = seedPart(world, { name: "Spare" });
    const assetId = seedAsset(world);
    const second = seedAsset(world);
    const planned = seedAsset(world, { status: "planned" });
    writeTx(db, tx => tx.insert(assetConsumable).values(
      [assetId, second, planned].map(id => ({ id: newId(), assetId: id, partId, role: "filter" as const, qtyMilli: 2000 })),
    ).run());
    const review = {
      partId, expectedAccountId: world.user.id, expectedQuantity: { unit: "pcs", trackingMode: "discrete" } as const,
      expectedBalanceMilli: 0, countedMilli: 3000, idempotencyKey: "count-from-equipment",
      equipmentSource: { assetId, partName: "Spare" },
    };
    expect(stockTakeInput.safeParse({ ...review, expectedBalanceMilli: undefined }).success).toBe(false);
    expect(stockTakeInput.safeParse({ ...review, expectedAccountId: undefined }).success).toBe(false);
    expect(stockTakeInput.safeParse({ ...review, expectedQuantity: undefined }).success).toBe(false);
    for (const equipmentSource of [{ assetId, partName: "Old name" }, { assetId: planned, partName: "Spare" }]) {
      expect(await stockTake({ ...review, equipmentSource })).toMatchObject({ ok: false, error: "equipment_supply_changed" });
    }
    expect(await stockTake({ ...review, countedMilli: 0, lotId: newId() }))
      .toMatchObject({ ok: false, error: "supply_counting_changed" });
    const receipt = unwrap(await stockTake(review));
    expect(receipt.deltaMilli).toBe(3000);
    expect(unwrap(await stockTake(review))).toEqual(receipt);
    expect(await stockTake({ ...review, idempotencyKey: "count-from-second", equipmentSource: { assetId: second, partName: "Spare" } }))
      .toMatchObject({ ok: false, error: "stock_count_balance_changed" });
    writeTx(db, tx => tx.delete(assetConsumable).where(eq(assetConsumable.assetId, assetId)).run());
    expect(await stockTake({ ...review, idempotencyKey: "count-after-unlink", expectedBalanceMilli: 3000, countedMilli: 1000 }))
      .toMatchObject({ ok: false, error: "equipment_supply_changed" });
    expect(getStock(db, partId).onHandMilli).toBe(3000);
  });

  it("rejects a stale count after a purchase and only accepts a fresh recount", async () => {
    const partId = seedPart(world);
    unwrap(await addPurchase({ partId, qtyMilli: 5000 }));
    const expectedBalanceMilli = getStock(world.handle.db, partId).onHandMilli;
    unwrap(await addPurchase({ partId, qtyMilli: 2000 }));

    expect(await stockTake({ partId, countedMilli: 4000, expectedBalanceMilli })).toMatchObject({
      ok: false,
      error: "stock_count_balance_changed",
      details: { expectedBalanceMilli: 5000, currentBalanceMilli: 7000 },
    });
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(7000);
    expect(world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.partId, partId)).all()).toHaveLength(2);
    expect(world.handle.db.select().from(auditLog).where(eq(auditLog.action, "stock_counted")).all()).toHaveLength(0);

    const recount = { partId, countedMilli: 6000, expectedBalanceMilli: 7000, idempotencyKey: "fixture-recount" };
    const saved = unwrap(await stockTake(recount));
    expect(saved.deltaMilli).toBe(-1000);
    expect(unwrap(await stockTake(recount))).toEqual(saved);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(6000);
  });

  it("writes the difference, not the count", async () => {
    const partId = seedPart(world);
    unwrap(await addPurchase({ partId, qtyMilli: 5000 }));

    const result = unwrap(await stockTake({ partId, countedMilli: 3000 }));
    expect(result.matched).toBe(false);
    expect(result.deltaMilli).toBe(-2000);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(3000);

    const rows = world.handle.db
      .select()
      .from(stockTransaction)
      .where(eq(stockTransaction.partId, partId))
      .all();
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.reason === "stock_take")).toBe(true);
  });

  it("writes nothing when the shelf matches, and says so", async () => {
    const partId = seedPart(world);
    unwrap(await addPurchase({ partId, qtyMilli: 2000 }));
    const result = unwrap(await stockTake({ partId, countedMilli: 2000 }));
    expect(result.matched).toBe(true);
    expect(result.transactionId).toBeNull();
    expect(
      world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.partId, partId)).all(),
    ).toHaveLength(1);
  });

  it("can record a negative balance honestly", async () => {
    const partId = seedPart(world);
    unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    unwrap(await stockTake({ partId, countedMilli: 0, notes: "the shelf is empty" }));
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(0);
  });
});

describe("stock discrepancy reconciliation", () => {
  function discrepancy(partId: string, lotId: string | null = null) {
    return writeTx(world.handle.db, (tx) => {
      const ctx = userContext({ user: world.user }, tx);
      recordTransaction(tx, ctx, { partId, lotId, qtyMilli: -1000, kind: "adjustment", reason: "stock_take" });
      raiseNegativeStockAlert(tx, ctx, getPart(tx, partId), -1000, lotId, "A stock adjustment");
      return tx.select().from(appAlert).where(eq(appAlert.entityId, partId)).get()!;
    });
  }

  it("keeps a discrepancy open while another lot is short, even with a future receipt", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const short = unwrap(await upsertLot({ partId, label: "Short" }));
    const surplus = unwrap(await upsertLot({ partId, label: "Surplus" }));
    const alert = discrepancy(partId, short.lotId);
    unwrap(await addPurchase({ partId, lotId: surplus.lotId, qtyMilli: 4000 }));
    const today = localDateOf(Date.now(), "Europe/Helsinki");
    unwrap(await addPurchase({ partId, lotId: short.lotId, qtyMilli: 1000, occurredOn: addDaysLocal(today, 1) }));

    expect(unwrap(await stockTake({ partId, lotId: surplus.lotId, countedMilli: 4000 })).matched).toBe(true);
    expect(world.handle.db.select().from(appAlert).where(eq(appAlert.id, alert.id)).get()?.resolvedAtMs).toBeNull();

    // A current receipt changes the balance. Explicitly counting is what closes the alert.
    unwrap(await addPurchase({ partId, lotId: short.lotId, qtyMilli: 1000 }));
    expect(world.handle.db.select().from(appAlert).where(eq(appAlert.id, alert.id)).get()?.resolvedAtMs).toBeNull();
    expect(unwrap(await stockTake({ partId, lotId: surplus.lotId, countedMilli: 4000 })).matched).toBe(true);
    expect(world.handle.db.select().from(appAlert).where(eq(appAlert.id, alert.id)).get()?.resolvedAtMs).toEqual(expect.any(Number));
  });

  it("closes a previously seen discrepancy on a matching count today, keeping its history", async () => {
    const partId = seedPart(world);
    const alert = discrepancy(partId);
    const seen = { acknowledgedAtMs: Date.now(), acknowledgedBy: world.user.id };
    writeTx(world.handle.db, (tx) => tx.update(appAlert).set(seen).where(eq(appAlert.id, alert.id)).run());
    unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    const today = localDateOf(Date.now(), "Europe/Helsinki");
    const readAlert = () => world.handle.db.select().from(appAlert).where(eq(appAlert.id, alert.id)).get();
    expect(unwrap(await stockTake({ partId, countedMilli: 0, occurredOn: addDaysLocal(today, -1) })).matched).toBe(true);
    expect(readAlert()).toMatchObject({ ...seen, resolvedAtMs: null });

    expect(unwrap(await stockTake({ partId, countedMilli: 0, occurredOn: today }))).toEqual({
      transactionId: null,
      deltaMilli: 0,
      matched: true,
    });
    const resolved = readAlert();
    expect(resolved).toEqual({ ...alert, ...seen, resolvedAtMs: expect.any(Number) });
    expect(world.handle.db.select().from(stockTransaction).where(eq(stockTransaction.partId, partId)).all()).toHaveLength(2);
    expect(unwrap(await stockTake({ partId, countedMilli: 0 })).matched).toBe(true);
    expect(readAlert()).toEqual(resolved);
  });
});

describe("explodeKit and undoExplode", () => {
  it("moves the stock from the kit to its contents, and nothing is counted twice", async () => {
    const filterId = seedPart(world, { name: "Filter" });
    const kitId = seedPart(world, { name: "Filter kit", isKit: true });
    seedKitComponent(world, kitId, filterId, 2000);
    unwrap(await addPurchase({ partId: kitId, qtyMilli: 1000 }));

    const { groupId, componentPartIds } = unwrap(await explodeKit({ kitPartId: kitId, count: 1 }));
    expect(componentPartIds).toEqual([filterId]);
    expect(getStock(world.handle.db, kitId).onHandMilli).toBe(0);
    expect(getStock(world.handle.db, filterId).onHandMilli).toBe(2000);

    expect(expectRefusal(await undoExplode({ kitPartId: filterId, groupId }))).toBe("not_found");
    unwrap(await undoExplode({ kitPartId: kitId, groupId }));
    expect(getStock(world.handle.db, kitId).onHandMilli).toBe(1000);
    expect(getStock(world.handle.db, filterId).onHandMilli).toBe(0);
  });

  it("refuses to undo the same opening twice", async () => {
    const filterId = seedPart(world, { name: "Filter" });
    const kitId = seedPart(world, { name: "Filter kit", isKit: true });
    seedKitComponent(world, kitId, filterId, 1000);
    unwrap(await addPurchase({ partId: kitId, qtyMilli: 2000 }));
    const { groupId } = unwrap(await explodeKit({ kitPartId: kitId, count: 1 }));
    unwrap(await undoExplode({ kitPartId: kitId, groupId }));
    expect(expectRefusal(await undoExplode({ kitPartId: kitId, groupId }))).toBe(
      "already_reversed",
    );
  });

  it("refuses to open something that is not a kit", async () => {
    const partId = seedPart(world);
    expect(expectRefusal(await explodeKit({ kitPartId: partId, count: 1 }))).toBe("not_a_kit");
  });

  it("refuses to open a kit with no contents listed", async () => {
    const kitId = seedPart(world, { isKit: true });
    expect(expectRefusal(await explodeKit({ kitPartId: kitId, count: 1 }))).toBe("kit_empty");
  });
});

describe("correctTransaction", () => {
  it("appends a mirror row and leaves the original in place", async () => {
    const partId = seedPart(world);
    const { transactionId } = unwrap(await addPurchase({ partId, qtyMilli: 3000 }));

    expect(expectRefusal(await correctTransaction({
      partId: seedPart(world), transactionId, reason: "manual_correction", notes: "Different item",
    }))).toBe("not_found");
    const correction = unwrap(
      await correctTransaction({
        partId,
        transactionId,
        reason: "manual_correction",
        notes: "wrong item — it was the bathroom filter",
      }),
    );
    expect(correction.qtyMilli).toBe(-3000);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(0);

    const rows = world.handle.db
      .select()
      .from(stockTransaction)
      .where(eq(stockTransaction.partId, partId))
      .all();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === transactionId)?.qtyMilli).toBe(3000);
  });

  it("refuses a second correction of the same row", async () => {
    const partId = seedPart(world);
    const { transactionId } = unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    unwrap(
      await correctTransaction({
        partId,
        transactionId,
        reason: "manual_correction",
        notes: "first",
      }),
    );
    expect(
      expectRefusal(
        await correctTransaction({
          partId,
          transactionId,
          reason: "manual_correction",
          notes: "second",
        }),
      ),
    ).toBe("already_reversed");
  });

  it("insists on a reason", async () => {
    const partId = seedPart(world);
    const { transactionId } = unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    expect(
      expectRefusal(
        await correctTransaction({
          partId,
          transactionId,
          reason: "manual_correction",
          notes: "   ",
        }),
      ),
    ).toBe("invalid_request");
  });
});

describe("setEstimate", () => {
  it("writes the implied delta so the ledger and the percentage agree", async () => {
    const partId = seedPart(world, {
      trackingMode: "estimated",
      unit: "l",
      tracksLots: true,
    });
    const { lotId } = unwrap(
      await upsertLot({
        partId,
        label: "5 l can",
        initialQtyMilli: 5000,
        isOpen: true,
      }),
    );

    const result = unwrap(await setEstimate({ partId, lotId, estimatePct: 40 }));
    expect(result.estimatePct).toBe(40);
    expect(result.remainingMilli).toBe(2000);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2000);

    // Setting the same percentage again writes no row: there is no change to record.
    const again = unwrap(await setEstimate({ partId, lotId, estimatePct: 40 }));
    expect(again.transactionId).toBeNull();
  });

  it("rejects a stale estimate snapshot without changing the new estimate or its ledger", async () => {
    const partId = seedPart(world, { trackingMode: "estimated", unit: "l", tracksLots: true });
    const { lotId } = unwrap(await upsertLot({ partId, label: "Fixture can", initialQtyMilli: 5_000, isOpen: true }));
    const lot = () => world.handle.db.select().from(partLot).where(eq(partLot.id, lotId)).get()!;
    const read = lot();
    const expectedLot = { updatedAtMs: read.updatedAtMs, estimatePct: read.estimatePct };
    const result = unwrap(await setEstimate({ partId, lotId, estimatePct: 43, expectedLot }));
    expect(result.remainingMilli).toBe(2_150);
    expect(expectRefusal(await setEstimate({ partId, lotId, estimatePct: 80, expectedLot }))).toBe("estimate_lot_changed");
    const current = lot();
    expect(current.estimatePct).toBe(43);
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2_150);

    unwrap(await upsertLot({ partId, lotId, label: "Fixture can", initialQtyMilli: 5_000, isOpen: false }));
    expect(expectRefusal(await setEstimate({
      partId, lotId, estimatePct: 80,
      expectedLot: { updatedAtMs: current.updatedAtMs, estimatePct: current.estimatePct },
    }))).toBe("estimate_lot_changed");
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(2_150);
  });

  it("refuses a percentage on an item that is not tracked as an estimate", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const { lotId } = unwrap(await upsertLot({ partId, label: "box", isOpen: true }));
    expect(expectRefusal(await setEstimate({ partId, lotId, estimatePct: 50 }))).toBe(
      "part_not_estimated",
    );
  });

  it("refuses a lot with no full size, because a percentage of nothing means nothing", async () => {
    const partId = seedPart(world, {
      trackingMode: "estimated",
      unit: "l",
      tracksLots: true,
    });
    expect(
      expectRefusal(await upsertLot({ partId, label: "unknown can", isOpen: true })),
    ).toBe("lot_initial_qty_missing");
    expect(expectRefusal(await upsertLot({ partId, label: "Zero capacity", initialQtyMilli: 0 }))).toBe("lot_initial_qty_missing");
  });
});

describe("part definition edits", () => {
  it("refuses a lot on an item that does not track lots", async () => {
    const partId = seedPart(world, { tracksLots: false });
    expect(expectRefusal(await upsertLot({ partId, label: "box" }))).toBe(
      "part_does_not_track_lots",
    );
  });

  it("suppresses fractional discrete pack advice and preserves unchanged legacy sizes on supplier edits", async () => {
    const db = world.handle.db;
    const partId = seedPart(world, { reorderThresholdMilli: 500 });
    const supplier = { partId, supplierName: "Store", packQtyMilli: 500, isPreferred: true };
    expect(await upsertSupplier(supplier)).toMatchObject({
      ok: false, error: "pack_requires_whole_units", details: { fieldErrors: { packQtyMilli: [expect.any(String)] } },
    });
    const supplierId = newId();
    writeTx(db, tx => tx.insert(partSupplier).values({ ...supplier, id: supplierId }).run());
    const edit = { ...supplier, supplierId, supplierName: "New name", requestId: "rename-old-pack" };
    unwrap(await upsertSupplier(edit));
    const shopping = () => readShoppingList(db, { today: "2026-06-10", horizonDays: 30 });
    expect(shopping().groups[0]).toMatchObject({
      supplierName: "New name", lines: [{ packQtyMilli: null, packsNeeded: null, suggestion: { suggestedOrderMilli: 1000 } }],
    });
    expect(shoppingListAsText(shopping())).not.toContain("packs of");
    expect(expectRefusal(await upsertSupplier({ ...edit, requestId: "changed-pack", packQtyMilli: 250 })))
      .toBe("pack_requires_whole_units");
    unwrap(await upsertSupplier({ ...edit, requestId: "corrected-pack", packQtyMilli: 2000 }));
    // The old retry confirms the original result without revalidating or restoring its fraction.
    expect(unwrap(await upsertSupplier(edit))).toEqual({ supplierId });
    expect(expectRefusal(await upsertSupplier({ ...edit, packQtyMilli: 250 }))).toBe("supplier_request_conflict");
    expect(shopping().groups[0]?.lines[0]).toMatchObject({ packQtyMilli: 2000, packsNeeded: 1 });
  });

  it("replays a committed supplier when its response was lost, without reapplying preference", async () => {
    const partId = seedPart(world);
    const request = { partId, supplierId: null, requestId: "fixture-supplier-request", supplierName: "First supplier", isPreferred: true };
    const accepted = runOperation(supplierOperation, request, { user: world.user }).data;
    expect(unwrap(await upsertSupplier(request))).toEqual(accepted);
    expect(expectRefusal(await upsertSupplier({ ...request, supplierName: "Edited after retry" }))).toBe("supplier_request_conflict");
    const second = unwrap(await upsertSupplier({ ...request, requestId: "fixture-supplier-second", supplierName: "Second supplier" }));
    expect(second.supplierId).not.toBe(accepted.supplierId);
    // Replaying the first request must preserve the newer, independently recorded preference.
    expect(unwrap(await upsertSupplier(request))).toEqual(accepted);
    const suppliers = world.handle.db.select().from(partSupplier).where(eq(partSupplier.partId, partId)).all();
    expect(suppliers).toHaveLength(2);
    expect(suppliers.filter((row) => row.isPreferred).map((row) => row.id)).toEqual([second.supplierId]);
    const audit = world.handle.db.select().from(auditLog).where(eq(auditLog.entityId, accepted.supplierId)).all();
    expect(audit).toMatchObject([{ action: "created", entityTable: "part_supplier", actorUserId: world.user.id }]);
  });

  it("confirms supplier creates and edits after housekeeping without reverting later changes", async () => {
    const partId = seedPart(world);
    const original = { partId, requestId: "housekeeping-create", supplierName: "Original supplier", isPreferred: true };
    const accepted = runOperation(supplierOperation, original, { user: world.user }).data;
    const edited = { ...original, supplierId: accepted.supplierId, requestId: "housekeeping-edit", supplierName: "Renamed supplier" };
    unwrap(await upsertSupplier(edited));
    unwrap(await upsertSupplier({ ...edited, requestId: "housekeeping-later", leadTimeDays: 3, lastPriceCents: 500 }));
    const replacement = unwrap(await upsertSupplier({ partId, supplierName: "New preference", isPreferred: true }));
    unwrap(await createPart({
      name: "Generic receipt fixture",
      trackingMode: "discrete",
      unit: "pcs",
      idempotencyKey: "housekeeping-other-action",
    }));

    const receiptTimes = world.handle.db.select({ at: idempotencyKey.createdAtMs }).from(idempotencyKey).all();
    const clock = fakeClock(Math.max(...receiptTimes.map((receipt) => receipt.at)));
    clock.advance(IDEMPOTENCY_RETENTION_MS + 1);
    expect(runHousekeeping({ handle: world.handle, clock, checkpoint: false }).idempotencyDeleted).toBe(1);
    expect(world.handle.db.select().from(idempotencyKey).where(eq(idempotencyKey.key, "housekeeping-other-action")).get()).toBeUndefined();

    expect(unwrap(await upsertSupplier(original))).toEqual(accepted);
    expect(unwrap(await upsertSupplier(edited))).toEqual(accepted);
    expect(expectRefusal(await upsertSupplier({ ...edited, leadTimeDays: 5 }))).toBe("supplier_request_conflict");
    expect(expectRefusal(await upsertSupplier({ ...edited, requestId: original.requestId }))).toBe("supplier_request_conflict");
    const suppliers = () => world.handle.db.select().from(partSupplier).where(eq(partSupplier.partId, partId)).all();
    expect(suppliers()).toHaveLength(2);
    expect(suppliers().find((row) => row.id === accepted.supplierId)).toMatchObject({
      supplierName: "Renamed supplier",
      leadTimeDays: 3,
      lastPriceCents: 500,
      isPreferred: false,
    });
    expect(suppliers().find((row) => row.isPreferred)?.id).toBe(replacement.supplierId);
    expect(world.handle.db.select().from(auditLog).where(eq(auditLog.entityId, accepted.supplierId)).all()).toHaveLength(3);

    unwrap(await removeSupplier({ partId, supplierId: accepted.supplierId }));
    expect(unwrap(await upsertSupplier(original))).toEqual(accepted);
    expect(unwrap(await upsertSupplier(edited))).toEqual(accepted);
    expect(suppliers().map((row) => row.id)).toEqual([replacement.supplierId]);
  });

  it("isolates supplier replay from other users and actions using the same raw key", async () => {
    const requestId = "fixture-raw-key";
    const partData = { name: "Fixture part", trackingMode: "discrete", unit: "pcs", idempotencyKey: requestId };
    for (const key of ["SUPPLIES.PART-CREATE:fixture", "supplies.supplier-create:fixture", "SUPPLIES.SUPPLIER:fixture", "SUPPLIES.PURCHASE:fixture", "HOUSE.ENDPOINT-CREATE:fixture"]) {
      expect(expectRefusal(await createPart({ ...partData, idempotencyKey: key }))).toBe("invalid_request");
    }
    const item = unwrap(await createPart(partData));
    const request = { requestId, partId: item.partId, supplierName: "Fixture supplier" };
    const first = unwrap(await upsertSupplier(request));
    expect(unwrap(await createPart(partData))).toEqual(item);
    const other = seedUser(world.handle, { username: "fixture-other", name: "Other household member" });
    mocks.userId.current = other.id;
    const second = unwrap(await upsertSupplier(request));
    expect(second.supplierId).not.toBe(first.supplierId);
    expect(unwrap(await upsertSupplier(request))).toEqual(second);
    mocks.userId.current = world.user.id;
    expect(unwrap(await upsertSupplier(request))).toEqual(first);
    expect(world.handle.db.select().from(partSupplier).where(eq(partSupplier.partId, item.partId)).all()).toHaveLength(2);
  });

  it("keeps a supplier and a lot attached to the item where they were recorded", async () => {
    const first = seedPart(world, { tracksLots: true });
    const second = seedPart(world, { tracksLots: true });
    const supplier = unwrap(await upsertSupplier({ partId: first, supplierName: "Original", isPreferred: true }));
    const preferred = unwrap(await upsertSupplier({ partId: second, supplierName: "Second", isPreferred: true }));
    const lot = unwrap(await upsertLot({ partId: first, label: "Batch 1", isOpen: true }));
    expect(expectRefusal(await setEstimate({ partId: second, lotId: lot.lotId, estimatePct: 20 }))).toBe("lot_part_mismatch");
    expect(expectRefusal(await upsertSupplier({ ...supplier, partId: second, supplierName: "Misfiled", isPreferred: true }))).toBe("not_found");
    expect(expectRefusal(await removeSupplier({ ...supplier, partId: second }))).toBe("not_found");
    expect(expectRefusal(await upsertLot({ ...lot, partId: second, label: "Misfiled", isOpen: false }))).toBe("not_found");
    for (const [id, partId] of [[supplier.supplierId, first], [preferred.supplierId, second]] as const) {
      expect(world.handle.db.select().from(partSupplier).where(eq(partSupplier.id, id)).get()).toMatchObject({ partId, isPreferred: true });
    }
    expect(world.handle.db.select().from(partLot).where(eq(partLot.id, lot.lotId)).get()).toMatchObject({ partId: first, label: "Batch 1", isOpen: true });
  });

  it("keeps exactly one preferred supplier per item", async () => {
    const partId = seedPart(world);
    unwrap(await upsertSupplier({ partId, supplierName: "Motonet", isPreferred: true }));
    unwrap(await upsertSupplier({ partId, supplierName: "Bauhaus", isPreferred: true }));
    const preferred = world.handle.db
      .select()
      .from(partSupplier)
      .where(eq(partSupplier.partId, partId))
      .all()
      .filter((row) => row.isPreferred);
    expect(preferred).toHaveLength(1);
    expect(preferred[0]?.supplierName).toBe("Bauhaus");
  });

  it("refuses a kit inside a kit", async () => {
    const innerKitId = seedPart(world, { name: "Inner kit", isKit: true });
    const outerKitId = seedPart(world, { name: "Outer kit", isKit: true });
    expect(
      expectRefusal(
        await setKitComponents({
          partId: outerKitId,
          components: [{ componentPartId: innerKitId, qtyMilli: 1000 }],
        }),
      ),
    ).toBe("nested_kit");
  });

  it("refuses a kit that contains itself", async () => {
    const kitId = seedPart(world, { isKit: true });
    expect(
      expectRefusal(
        await setKitComponents({
          partId: kitId,
          components: [{ componentPartId: kitId, qtyMilli: 1000 }],
        }),
      ),
    ).toBe("kit_self_component");
  });

  it("archives without touching the ledger, and restores", async () => {
    const partId = seedPart(world);
    unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    unwrap(await setPartArchived({ partId, archived: true }));
    expect(
      world.handle.db.select().from(part).where(eq(part.id, partId)).get()?.archivedAtMs,
    ).not.toBeNull();
    expect(getStock(world.handle.db, partId).onHandMilli).toBe(1000);

    unwrap(await setPartArchived({ partId, archived: false }));
    expect(
      world.handle.db.select().from(part).where(eq(part.id, partId)).get()?.archivedAtMs,
    ).toBeNull();
  });

  it("stores the lot dates it was given", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const { lotId } = unwrap(
      await upsertLot({
        partId,
        label: "2028 box",
        expiresOn: "2028-01-31",
        purchasedOn: "2026-01-02",
        isOpen: false,
      }),
    );
    const row = world.handle.db.select().from(partLot).where(eq(partLot.id, lotId)).get();
    expect(row?.expiresOn).toBe("2028-01-31");
    expect(row?.purchasedOn).toBe("2026-01-02");
  });
});

describe("one-time shopping requests", () => {
  function edit(partId: string, remainingMilli: number, expectedVersion: string | null, requestId: string) {
    return { partId, remainingMilli, expectedVersion, requestId, expectedAccountId: world.user.id };
  }

  function current(partId: string) {
    return world.handle.db.select().from(shoppingRequest).where(eq(shoppingRequest.partId, partId)).get();
  }

  it("creates a measured supply and one request, then confirms without restoring delivered quantities", async () => {
    const { db } = world.handle;
    const draft = { name: "Synthetic cleaner", unit: "l", remainingMilli: 1250,
      expectedAccountId: world.user.id, requestId: "shopping-cleaner" };
    mocks.userId.current = null;
    expect(expectRefusal(await createSupplyForShopping(draft))).toBe("unauthorized");
    mocks.userId.current = seedUser(world.handle, { username: "shopper", name: "Other shopper" }).id;
    expect(expectRefusal(await createSupplyForShopping(draft))).toBe("shopping_account_changed");
    expect(db.select().from(part).all()).toHaveLength(0);
    mocks.userId.current = world.user.id;
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption after commit"); });
    expect(expectRefusal(await createSupplyForShopping(draft))).toBe("internal");
    const pending = db.select().from(shoppingRequest).get()!;
    expect(pending).toMatchObject({ remainingMilli: 1250, createdBy: world.user.id });
    const { partId } = pending;
    expect(getPart(db, partId)).toMatchObject({ name: draft.name, unit: "l", trackingMode: "measured",
      stockMode: "stocked", reorderThresholdMilli: null, reorderTargetMilli: null });
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(db.select().from(auditLog).where(eq(auditLog.entityId, partId)).all()).toHaveLength(2);
    expect(db.select().from(eventOutbox).where(eq(eventOutbox.entityKey, partId)).all()).toMatchObject([{ topic: "inventory.changed" }]);
    unwrap(await addPurchase({ partId, expectedAccountId: world.user.id, qtyMilli: 1250,
      shoppingRequestVersion: pending.version, requestId: "receive-new-cleaner" }));
    expect(current(partId)).toBeUndefined();
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    mocks.revalidatePath.mockClear();
    expect(unwrap(await createSupplyForShopping(draft))).toEqual({ partId, name: draft.name, unit: draft.unit });
    for (const path of ["/supplies", "/supplies/shopping", `/supplies/${partId}`]) {
      expect(mocks.revalidatePath).toHaveBeenCalledWith(path);
    }
    expect(current(partId)).toBeUndefined();
    const later = unwrap(await setShoppingRequest(edit(partId, 500, null, "another-cleaner")));
    unwrap(await createSupplyForShopping(draft));
    expect(current(partId)).toMatchObject(later);
    expect(db.select().from(part).all()).toHaveLength(1);
    expect(db.select().from(stockTransaction).all()).toHaveLength(1);
  });

  it("rolls back invalid quantities and refuses to reuse a creation receipt for different work", async () => {
    const { db } = world.handle;
    const supply = { name: "Cartridge", unit: "pcs", requestId: "shopping-cartridge", expectedAccountId: world.user.id };
    for (const remainingMilli of [0, -1000, 1000.5]) {
      expect(expectRefusal(await createSupplyForShopping({ ...supply, remainingMilli }))).toBe("invalid_request");
    }
    expect(expectRefusal(await createSupplyForShopping({ ...supply, remainingMilli: 750 }))).toBe("qty_not_whole_unit");
    expect(db.select().from(part).all()).toHaveLength(0);
    expect(db.select().from(shoppingRequest).all()).toHaveLength(0);
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    const draft = { ...supply, remainingMilli: 2000 };
    const saved = unwrap(await createSupplyForShopping(draft));
    expect(getPart(db, saved.partId).trackingMode).toBe("discrete");
    for (const patch of [{ remainingMilli: 3000 }, { name: "Other" }, { unit: "kg" }]) {
      expect(expectRefusal(await createSupplyForShopping({ ...draft, ...patch }))).toBe("shopping_request_conflict");
    }
    expect(expectRefusal(await createSupplyForWork(supply))).toBe("plan_supply_request_conflict");
    const work = { ...supply, name: "Seal", requestId: "work-supply" };
    const seal = unwrap(await createSupplyForWork(work));
    expect(expectRefusal(await createSupplyForShopping({ ...work, remainingMilli: 1000 }))).toBe("shopping_request_conflict");
    expect(current(seal.partId)).toBeUndefined();
    expect(current(saved.partId)?.remainingMilli).toBe(2000);
  });

  it("checks duplicate names on active stocked supplies without merging or changing requests", async () => {
    const { db } = world.handle;
    const existing = seedPart(world, { name: "  Käsi   saippua " });
    const request = unwrap(await setShoppingRequest(edit(existing, 3000, null, "prior-soap-request")));
    const draft = { name: "KASI saippua", unit: "ml", requestId: "shopping-soap", expectedAccountId: world.user.id, remainingMilli: 1200 };
    expect(expectRefusal(await createSupplyForShopping(draft))).toBe("shopping_supply_exists");
    expect(current(existing)).toMatchObject(request);
    expect(db.select().from(part).all()).toHaveLength(1);
    unwrap(await setShoppingRequest(edit(existing, 0, request.version, "clear-soap-request")));
    writeTx(db, tx => tx.update(part).set({ archivedAtMs: Date.now() }).where(eq(part.id, existing)).run());
    seedPart(world, { name: draft.name, isKit: true, stockMode: "not_stocked" });
    const saved = unwrap(await createSupplyForShopping(draft));
    expect(current(saved.partId)?.remainingMilli).toBe(1200);
    expect(expectRefusal(await createSupplyForShopping({ ...draft, requestId: "another-soap-save" }))).toBe("shopping_supply_exists");
    expect(db.select().from(shoppingRequest).all()).toHaveLength(1);
  });

  it("replaces and clears the reviewed quantity without changing stock or reorder settings", async () => {
    const partId = seedPart(world, { reorderThresholdMilli: 1000, reorderTargetMilli: 3000 });
    const create = edit(partId, 2000, null, "request-two-filters");
    mocks.userId.current = null;
    expect(expectRefusal(await setShoppingRequest(create))).toBe("unauthorized");
    mocks.userId.current = world.user.id;
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption"); });
    expect(expectRefusal(await setShoppingRequest(create))).toBe("internal");
    const first = unwrap(await setShoppingRequest(create));
    expect(current(partId)).toMatchObject(first);
    expect(expectRefusal(await setShoppingRequest({ ...create, remainingMilli: 4000 }))).toBe("shopping_request_conflict");

    const peer = seedUser(world.handle, { username: "other-shopper", name: "Other member" });
    mocks.userId.current = peer.id;
    expect(expectRefusal(await setShoppingRequest(create))).toBe("shopping_account_changed");
    const second = unwrap(await setShoppingRequest({ ...edit(partId, 4000, first.version, "request-four-filters"), expectedAccountId: peer.id }));
    expect(second.version).not.toBe(first.version);
    mocks.userId.current = world.user.id;
    expect(await setShoppingRequest(edit(partId, 0, first.version, "clear-old-request")))
      .toMatchObject({ ok: false, error: "shopping_request_changed", details: second });
    const clear = edit(partId, 0, second.version, "clear-current-request");
    const empty = { partId, remainingMilli: 0, version: null };
    expect(unwrap(await setShoppingRequest(clear))).toEqual(empty);
    expect(await setShoppingRequest(edit(partId, 1000, second.version, "replace-cleared-request")))
      .toMatchObject({ ok: false, error: "shopping_request_changed", details: empty });
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    expect(unwrap(await setShoppingRequest(create))).toEqual(first);
    expect(unwrap(await setShoppingRequest(clear))).toEqual(empty);
    expect(current(partId)).toBeUndefined();
    expect(getPart(world.handle.db, partId)).toMatchObject({ reorderThresholdMilli: 1000, reorderTargetMilli: 3000 });
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(0);
  });

  it("applies only explicitly received goods and protects a replacement with the same quantity", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const first = unwrap(await setShoppingRequest(edit(partId, 3000, null, "request-three-filters")));
    const delivery = { partId, expectedAccountId: world.user.id, qtyMilli: 1000, shoppingRequestVersion: first.version, requestId: "receive-one-filter" };
    unwrap(await addPurchase({ partId, qtyMilli: 1000 }));
    unwrap(await addPurchase({ partId, qtyMilli: 1000, occurredOn: "2099-01-02" }));
    expect(expectRefusal(await addPurchase({ ...delivery, occurredOn: "2099-01-02" }))).toBe("shopping_request_future_receipt");
    expect(current(partId)).toMatchObject(first);
    const received = unwrap(await addPurchase(delivery));
    const partial = current(partId)!;
    expect(partial.remainingMilli).toBe(2000);
    expect(partial.version).not.toBe(first.version);
    const replacement = unwrap(await setShoppingRequest(edit(partId, 2000, partial.version, "replace-two-filters")));
    expect(replacement.version).not.toBe(partial.version);
    expect(await addPurchase({ ...delivery, shoppingRequestVersion: partial.version, requestId: "stale-lot-receipt", newLot: { label: "Not yet received" } }))
      .toMatchObject({ ok: false, error: "shopping_request_changed", details: replacement });
    expect(world.handle.db.select().from(partLot).all()).toHaveLength(0);
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(3);
    const finalDelivery = { ...delivery, occurredOn: "2025-02-14", qtyMilli: 4000, shoppingRequestVersion: replacement.version, requestId: "receive-four-filters" };
    expect(unwrap(await addPurchase(finalDelivery)).qtyMilli).toBe(4000);
    expect(current(partId)).toBeUndefined();
    const newer = unwrap(await setShoppingRequest(edit(partId, 5000, null, "request-five-filters")));
    runHousekeeping({ handle: world.handle, clock: fakeClock(Date.now() + IDEMPOTENCY_RETENTION_MS + 1), checkpoint: false });
    expect(unwrap(await addPurchase(delivery))).toEqual(received);
    expect(expectRefusal(await addPurchase({ ...delivery, shoppingRequestVersion: newer.version }))).toBe("purchase_request_conflict");
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(4);
    expect(current(partId)).toMatchObject(newer);
  });

  it("checks the captured member before replaying a purchase or accepting a retry", async () => {
    const partId = seedPart(world);
    const first = unwrap(await setShoppingRequest(edit(partId, 2000, null, "guarded-request")));
    const delivery = { partId, qtyMilli: 1000, shoppingRequestVersion: first.version, expectedAccountId: world.user.id, idempotencyKey: "guarded-purchase" };
    expect(expectRefusal(await addPurchase({ ...delivery, expectedAccountId: undefined }))).toBe("invalid_request");
    expect(expectRefusal(await addPurchase({ ...delivery, idempotencyKey: undefined }))).toBe("invalid_request");
    mocks.revalidatePath.mockImplementationOnce(() => { throw new Error("fixture cache interruption"); });
    expect(expectRefusal(await addPurchase(delivery))).toBe("internal");
    const peer = seedUser(world.handle, { username: "second-shopper", name: "Other member" });
    writeTx(world.handle.db, tx => tx.insert(idempotencyKey).values({
      key: delivery.idempotencyKey, userId: peer.id, createdAtMs: Date.now(),
      responseJson: JSON.stringify({ ok: true, data: { transactionId: "different-submit", qtyMilli: 1000 } }),
    }).run());
    mocks.userId.current = peer.id;
    expect(expectRefusal(await addPurchase(delivery))).toBe("shopping_account_changed");
    expect(expectRefusal(await addPurchase({ ...delivery, shoppingRequestVersion: undefined }))).toBe("shopping_account_changed");
    mocks.userId.current = world.user.id;
    const saved = unwrap(await addPurchase(delivery));
    expect(world.handle.db.select().from(stockTransaction).all()).toEqual([expect.objectContaining({ id: saved.transactionId })]);
    expect(current(partId)?.remainingMilli).toBe(1000);
  });

  it("rolls back the request, lot and receipt together when the movement fails", async () => {
    const partId = seedPart(world, { tracksLots: true });
    const first = unwrap(await setShoppingRequest(edit(partId, 1000, null, "atomic-request")));
    const delivery = { partId, qtyMilli: 1000, newLot: { label: "Sealed carton" }, shoppingRequestVersion: first.version, expectedAccountId: world.user.id, requestId: "atomic-receipt" };
    world.handle.sqlite.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON stock_transaction BEGIN SELECT RAISE(ABORT, 'fixture stock failure'); END");
    expect(expectRefusal(await addPurchase(delivery))).toBe("internal");
    expect(current(partId)).toMatchObject(first);
    expect(world.handle.db.select().from(partLot).all()).toHaveLength(0);
    world.handle.sqlite.exec("DROP TRIGGER reject_receipt");
    const saved = unwrap(await addPurchase(delivery));
    expect(unwrap(await addPurchase(delivery))).toEqual(saved);
    expect(current(partId)).toBeUndefined();
    expect(world.handle.db.select().from(stockTransaction).all()).toHaveLength(1);
    expect(world.handle.db.select().from(partLot).all()).toHaveLength(1);
  });

  it("requires a stocked, active item and preserves the meaning of its remaining quantity", async () => {
    const kit = seedPart(world, { isKit: true, stockMode: "not_stocked" });
    expect(expectRefusal(await setShoppingRequest(edit(kit, 1000, null, "request-kit")))).toBe("shopping_part_unavailable");
    const discrete = seedPart(world);
    expect(expectRefusal(await setShoppingRequest(edit(discrete, 750, null, "request-fraction")))).toBe("qty_not_whole_unit");
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    const first = unwrap(await setShoppingRequest(edit(partId, 750, null, "request-measured")));
    const partEdit = { partId, name: "Soap", trackingMode: "measured", unit: "kg", tracksLots: false };
    expect(expectRefusal(await updatePart(partEdit))).toBe("part_has_shopping_request");
    expect(expectRefusal(await updatePart({ ...partEdit, unit: "l", trackingMode: "discrete" }))).toBe("part_has_shopping_request");
    unwrap(await setPartArchived({ partId, archived: true }));
    expect(expectRefusal(await setShoppingRequest(edit(partId, 1500, first.version, "replace-archived")))).toBe("shopping_part_unavailable");
    expect(expectRefusal(await addPurchase({ partId, qtyMilli: 750, shoppingRequestVersion: first.version, expectedAccountId: world.user.id, requestId: "receive-archived" }))).toBe("shopping_part_unavailable");
    unwrap(await setShoppingRequest(edit(partId, 0, first.version, "clear-archived")));
    unwrap(await setPartArchived({ partId, archived: false }));
    unwrap(await updatePart(partEdit));
    expect(getPart(world.handle.db, partId).unit).toBe("kg");
  });
});
