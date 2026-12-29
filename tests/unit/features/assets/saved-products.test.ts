import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { asset, haDevice } from "@/db/schema";
import { savedProducts } from "@/server/queries/assets/savedProducts";
import { testDb } from "../../../helpers/db";
import { linkDevice, T0 } from "../../ha-bridge/fixtures";

vi.mock("server-only", () => ({}));

let handle: DbHandle;
beforeEach(() => { handle = testDb(); });
afterEach(() => { handle.close(); });

const unit = {
  name: "Test lamp", manufacturer: "Demo", modelName: "X-25", category: "electrical", status: "installed",
  createdAtMs: T0, updatedAtMs: T0,
} as const;

it("groups trimmed case variants, preserving individual models, suffixes and product codes", () => {
  writeTx(handle.db, db => db.insert(asset).values([
    { ...unit, id: "b", name: "West", manufacturer: " demo ", modelName: " x-25 ", productCode: " vx-9 " },
    { ...unit, id: "a", name: "East", productCode: "Vx-9", status: "planned" },
    { ...unit, id: "c", name: "North", productCode: "Vx-9+" },
    { ...unit, id: "d", name: "South", productCode: " " },
    { ...unit, id: "e", modelName: "X-25+" },
    { ...unit, id: "f", modelName: "X25" },
    { ...unit, id: "g", modelName: "X 25" },
    { ...unit, id: "h", manufacturer: "Another" },
  ]).run());
  const products = savedProducts(handle.db);
  expect(products).toHaveLength(7);
  expect(products[0]?.manufacturer).toBe("Another");
  expect(products.filter(p => p.manufacturer === "Demo" && p.modelName === "X-25")).toEqual([
    { manufacturer: "Demo", modelName: "X-25", productCode: "", examples: ["South"] },
    { manufacturer: "Demo", modelName: "X-25", productCode: "Vx-9", examples: ["East", "West"] },
    { manufacturer: "Demo", modelName: "X-25", productCode: "Vx-9+", examples: ["North"] },
  ]);
});

it("excludes inactive, virtual, replaced and incomplete or placeholder products", () => {
  writeTx(handle.db, db => db.insert(asset).values([
    { ...unit, id: "current", status: "planned", name: "New lamp" },
    { ...unit, id: "replaced", replacedByAssetId: "current" },
    { ...unit, id: "removed", status: "removed", removedOn: "2026-03-10" },
    { ...unit, id: "lost", status: "lost" }, { ...unit, id: "virtual", isVirtual: true },
    { ...unit, id: "software", category: "software" }, { ...unit, id: "null", manufacturer: null },
    { ...unit, id: "generic", manufacturer: "Generic" }, { ...unit, id: "empty", modelName: " " },
    { ...unit, id: "na", modelName: "N/A" }, { ...unit, id: "unknown", modelName: "UNKNOWN" },
    { ...unit, id: "absent", manufacturer: " unavailable " }, { ...unit, id: "code", productCode: "unknown" },
    { ...unit, id: "long", modelName: "x".repeat(501) }, { ...unit, id: "break", modelName: "A\nB" },
  ]).run());
  expect(savedProducts(handle.db)).toEqual([
    { manufacturer: "Demo", modelName: "X-25", productCode: "", examples: ["New lamp"] },
  ]);
});

it("reads only saved product fields and example names in one query without HA fallback", () => {
  writeTx(handle.db, db => {
    db.insert(asset).values([
      { ...unit, id: "local", serialNumber: "Fixture serial", notes: "Fixture notes" },
      { ...unit, id: "linked", name: "Linked lamp", modelName: null },
    ]).run();
    db.insert(haDevice).values({
      deviceId: "device", manufacturer: unit.manufacturer, model: unit.modelName, modelCode: "HA-25",
      serialNumber: "Device serial", firstSeenMs: T0, lastSeenMs: T0,
    }).run();
  });
  linkDevice(handle, { assetId: "linked", deviceId: "device" });
  const queries = vi.spyOn(handle.sqlite, "prepare");
  try {
    expect(savedProducts(handle.db)).toEqual([
      { manufacturer: "Demo", modelName: "X-25", productCode: "", examples: ["Test lamp"] },
    ]);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]?.[0]).not.toMatch(/serial_number|notes|ha_device/i);
  } finally { queries.mockRestore(); }
});
