import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { asset, haDevice } from "@/db/schema";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { readModelGroups } from "@/server/queries/assets/modelGroups";
import { testDb } from "../../../helpers/db";
import { linkDevice, T0 } from "../../ha-bridge/fixtures";

vi.mock("server-only", () => ({}));

let handle: DbHandle;
beforeEach(() => { handle = testDb(); });
afterEach(() => { handle.close(); });

const unit = {
  name: "Fixture", manufacturer: "Demo", modelName: "X-25", category: "appliance", status: "installed",
  createdAtMs: T0, updatedAtMs: T0,
} as const;

function report(id: string, modelCode: string | null, manufacturer: string = unit.manufacturer) {
  writeTx(handle.db, db => db.insert(haDevice).values({
    deviceId: id, manufacturer, model: unit.modelName, modelCode,
    serialNumber: "Private serial", firstSeenMs: T0, lastSeenMs: T0,
  }).run());
  linkDevice(handle, { assetId: id, deviceId: id });
}

it("keeps HA and saved codes distinct, including hidden duplicates, without exposing serials", () => {
  const { db } = handle;
  writeTx(db, tx => tx.insert(asset).values([
    { ...unit, id: "a" }, { ...unit, id: "b", manufacturer: null, modelName: null },
    { ...unit, id: "c", productCode: "Vx-9" }, { ...unit, id: "d", productCode: " vx-9 " },
    { ...unit, id: "e", productCode: "Vx-9" }, { ...unit, id: "f", productCode: "VX-9" },
    { ...unit, id: "g", serialNumber: "Private serial" }, { ...unit, id: "h" },
    { ...unit, id: "suffix", productCode: "VX-9+" }, { ...unit, id: "conflict" },
  ]).run());
  report("a", "Vx-9");
  report("b", "vx-9");
  report("e", "Vx-9");
  report("f", "VX-9");
  report("conflict", null, "Another maker");
  const groups = readModelGroups(db);
  expect(groups.map(({ label, hint, assetIds }) => [label, hint, assetIds])).toEqual([
    ["Demo X-25", "Model code Vx-9", ["a", "b"]],
    ["Demo X-25", "Model code Vx-9 · Product code Vx-9", ["e", "f"]],
    ["Demo X-25", "No variant code", ["g", "h"]],
    ["Demo X-25", "Product code Vx-9", ["c", "d"]],
  ]);
  expect(new Set(groups.map(group => group.value)).size).toBe(4);
  expect(JSON.stringify(groups)).not.toContain("Private serial");
});

it("only groups current installed physical units with a complete matching make and model", () => {
  const { db } = handle;
  writeTx(db, tx => {
    tx.insert(asset).values([
      { ...unit, id: "b", manufacturer: " demo ", modelName: "x-25 " }, { ...unit, id: "a" },
      { ...unit, id: "planned", status: "planned" }, { ...unit, id: "virtual", isVirtual: true },
      { ...unit, id: "software", category: "software" }, { ...unit, id: "near", modelName: "X25" },
      { ...unit, id: "old", status: "retired", removedOn: "2026-03-10", replacedByAssetId: "a" },
      { ...unit, id: "other", manufacturer: "Another maker" },
    ]).run();
    for (const [i, details] of [{ manufacturer: null }, { manufacturer: "Generic" },
      { modelName: "N/A" }, { modelName: "unavailable" }, { modelName: "Unknown" }].entries()) {
      tx.insert(asset).values(["a", "b"].map(suffix => ({ ...unit, id: `${i}-${suffix}`, ...details }))).run();
    }
  });
  const groups = readModelGroups(db);
  expect(groups).toEqual([{
    label: "Demo X-25", hint: "", value: expect.stringMatching(/^[a-f0-9]{64}$/), assetIds: ["a", "b"],
  }]);
  writeTx(db, tx => tx.insert(asset).values({ ...unit, id: "new" }).run());
  expect(readModelGroups(db)[0]).toEqual({ ...groups[0], assetIds: ["a", "b", "new"] });
});

it("orders groups consistently with two reads regardless of size and reuses a supplied model map", () => {
  const { db } = handle;
  writeTx(db, tx => tx.insert(asset).values(Array.from({ length: 200 }, (_, index) => ({
    ...unit, id: String(index), modelName: index % 2 ? "Beta" : "Alpha",
  }))).run());
  const queries = vi.spyOn(handle.sqlite, "prepare");
  try {
    const groups = readModelGroups(db);
    expect(groups.map(group => [group.label, group.assetIds.length])).toEqual([["Demo Alpha", 100], ["Demo Beta", 100]]);
    expect(queries).toHaveBeenCalledTimes(2);
    const reversed = new Map([...equipmentModels(db)].reverse());
    queries.mockClear();
    expect(readModelGroups(db, reversed)).toEqual(groups);
    expect(queries).not.toHaveBeenCalled();
  } finally {
    queries.mockRestore();
  }
});
