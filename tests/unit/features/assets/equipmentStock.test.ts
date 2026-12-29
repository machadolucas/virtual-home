import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { assetConsumable, part, partLot, stockTransaction } from "@/db/schema";
import { readAssetDetail } from "@/server/queries/assets/detail";
import { makeWorld, seedAsset, seedPart, teardown, type World } from "../inventory/actionSetup";

vi.mock("server-only", () => ({}));

let world: World;
beforeEach(() => { world = makeWorld(); });
afterEach(() => { teardown(world); });

const today = "2026-03-02";
const nowMs = Date.parse("2026-03-02T10:00Z");
const audit = { createdAtMs: nowMs, updatedAtMs: nowMs };

function movement(
  partId: string, lotId: string | null, qtyMilli: number, occurredLocalDate = today,
): typeof stockTransaction.$inferInsert {
  return {
    id: newId(), partId, lotId, qtyMilli, occurredLocalDate,
    occurredAtMs: Date.parse(`${occurredLocalDate}T10:00Z`), createdAtMs: nowMs,
    kind: qtyMilli > 0 ? "purchase" : "consumption",
    reason: qtyMilli > 0 ? "purchase" : "maintenance_consumption",
  };
}

function readSupplies(assetId: string, lotQueries: 0 | 1) {
  const { db, sqlite } = world.handle;
  const prepare = vi.spyOn(sqlite, "prepare");
  try {
    const detail = readAssetDetail(db, assetId, { today, nowMs, batteryThresholdPct: 20, batteryStaleHours: 24 });
    expect(prepare.mock.calls.filter(([sql]) => /\bpart_lot\b/i.test(sql))).toHaveLength(lotQueries);
    expect(prepare.mock.calls.filter(([sql]) => /\bstock_transaction\b/i.test(sql))).toHaveLength(1 + lotQueries);
    return detail!.consumables;
  } finally {
    prepare.mockRestore();
  }
}

it("shares today's shelf and ordered lot balances across roles in one batch, including previously tracked lots", () => {
  const assetId = seedAsset(world);
  const liquid = seedPart(world, { trackingMode: "measured", unit: "l", tracksLots: false });
  const kit = seedPart(world, { isKit: true, tracksLots: true });
  const open = newId(), empty = newId(), incoming = newId(), sealed = newId(), box = newId();
  writeTx(world.handle.db, tx => {
    tx.insert(assetConsumable).values([
      { id: newId(), assetId, partId: liquid, role: "fluid", qtyMilli: 250 },
      { id: newId(), assetId, partId: liquid, role: "other", qtyMilli: 500 },
      { id: newId(), assetId, partId: kit, role: "filter", qtyMilli: 1000 },
    ]).run();
    tx.insert(partLot).values([
      { ...audit, id: sealed, partId: liquid, label: "Sealed", expiresOn: "2026-07-01" },
      { ...audit, id: incoming, partId: liquid, label: "Incoming", expiresOn: "2026-07-01" },
      { ...audit, id: empty, partId: liquid, label: "Unused" },
      { ...audit, id: open, partId: liquid, label: "Open", isOpen: true, expiresOn: "2026-08-01" },
      { ...audit, id: box, partId: kit, label: "Sealed" },
    ]).run();
    tx.insert(stockTransaction).values([
      movement(liquid, open, 1000, "2026-03-01"), movement(liquid, open, -350),
      movement(liquid, null, 250), movement(liquid, sealed, 1000),
      movement(liquid, incoming, 5000, "2026-03-03"), movement(liquid, open, -250, "2026-03-03"),
      movement(kit, box, 2000),
    ]).run();
  });

  const lines = readSupplies(assetId, 1);
  const fluid = {
    partId: liquid, trackingMode: "measured", onHandMilli: 1900,
    lots: [
      { value: open, label: "Open", balanceMilli: 650, hint: "expires 2026-08-01" },
      { value: empty, label: "Unused", balanceMilli: 0 },
      { value: incoming, label: "Incoming", balanceMilli: 0, hint: "expires 2026-07-01" },
      { value: sealed, label: "Sealed", balanceMilli: 1000, hint: "expires 2026-07-01" },
    ],
  };
  expect(lines).toMatchObject([
    { partId: kit, trackingMode: "discrete", isKit: true, onHandMilli: 2000,
      lots: [{ value: box, label: "Sealed", balanceMilli: 2000 }] },
    { ...fluid, role: "fluid", qtyMilli: 250 },
    { ...fluid, role: "other", qtyMilli: 500 },
  ]);
});

it("skips the lot query when the only supplies are archived or parts-list kits", () => {
  const assetId = seedAsset(world);
  const archived = seedPart(world, { tracksLots: true });
  const partsList = seedPart(world, { isKit: true, stockMode: "not_stocked" });
  writeTx(world.handle.db, tx => {
    tx.insert(assetConsumable).values([
      { id: newId(), assetId, partId: archived, role: "filter", qtyMilli: 1000 },
      { id: newId(), assetId, partId: partsList, role: "other", qtyMilli: 1000 },
    ]).run();
    tx.insert(partLot).values([
      { ...audit, id: newId(), partId: archived, label: "Past lot" },
      { ...audit, id: newId(), partId: partsList, label: "Former kit lot" },
    ]).run();
    tx.update(part).set({ archivedAtMs: nowMs }).where(eq(part.id, archived)).run();
  });
  expect(readSupplies(assetId, 0)).toMatchObject([
    { partId: archived, archivedAtMs: nowMs, lots: [], onHandMilli: 0 },
    { partId: partsList, stockMode: "not_stocked", lots: [], onHandMilli: 0 },
  ]);
});
