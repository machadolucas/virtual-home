import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { asset, assetHaLink, haDevice } from "@/db/schema";
import { writeTx, type DbHandle } from "@/db/client";
import { reportedProducts } from "@/server/queries/assets/haProduct";
import { browseRegistry } from "@/server/queries/ha/registry";
import { listEquipment } from "@/server/queries/assets/list";
import { searchRecords } from "@/server/queries/search";
import { applyRegistryList } from "@/server/ha/registryCache";
import { testDb } from "../../helpers/db";
import { linkDevice, linkEntity, seedAsset, T0 } from "./fixtures";
vi.mock("server-only", () => ({}));

const device = { id: "unit", manufacturer: "Fixture manufacturer", model: "Air fan", model_id: " FV-030 ", serial_number: "000FX877" };
const product = { manufacturer: device.manufacturer, modelName: device.model, modelCode: "FV-030", serialNumber: device.serial_number };
describe("Home Assistant product metadata", () => {
  let handle: DbHandle;
  let id: string;
  beforeEach(() => {
    handle = testDb();
    applyRegistryList(handle, "device", [device], T0);
    id = seedAsset(handle, { name: "Upstairs" });
  });
  afterEach(() => handle.close());

  it("follows one whole device, refreshes the product data and never fills the saved card", () => {
    linkDevice(handle, { assetId: id, deviceId: device.id, role: "status" });
    const details = () => reportedProducts(handle.db, id).get(id);
    expect(details()).toEqual(product);
    applyRegistryList(handle, "device", [{ ...device, name_by_user: "Renamed", model_id: "XX-1" }], T0 + 1);
    expect(details()).toEqual({ ...product, modelCode: "XX-1" });
    expect(handle.db.select().from(asset).get()).toMatchObject({ name: "Upstairs", manufacturer: null, modelName: null,
      serialNumber: null, productCode: null, updatedAtMs: T0 });
    applyRegistryList(handle, "device", [{ ...device, model_id: "unavailable", serial_number: "000000" }], T0 + 2);
    expect(details()).toEqual({ manufacturer: device.manufacturer, modelName: device.model });
    applyRegistryList(handle, "device", [{ ...device, disabled_by: "user" }], T0 + 3);
    expect(details()).toBeUndefined();
    applyRegistryList(handle, "device", [], T0 + 4);
    expect(details()).toBeUndefined();
    applyRegistryList(handle, "device", [device], T0 + 5);
    expect(details()).toEqual(product);
  });

  it("honours local fields and excludes conflicting or shared equipment", () => {
    linkDevice(handle, { assetId: id, deviceId: device.id });
    function update(values: Partial<typeof asset.$inferSelect>) {
      writeTx(handle.db, tx => tx.update(asset).set(values).where(eq(asset.id, id)).run());
    }
    update({ serialNumber: "local", manufacturer: "Fixture manufacturer", productCode: product.modelCode });
    expect(reportedProducts(handle.db).get(id)).toEqual({ modelName: device.model });
    update({ modelName: "Different model" });
    expect(reportedProducts(handle.db).size).toBe(0);
    update({ modelName: null, manufacturer: "Different brand" });
    expect(reportedProducts(handle.db).size).toBe(0);
    update({ manufacturer: null, status: "retired" });
    expect(reportedProducts(handle.db).size).toBe(0);
    update({ status: "installed" });
    linkDevice(handle, { assetId: seedAsset(handle, { name: "Another" }), deviceId: device.id });
    expect(reportedProducts(handle.db).size).toBe(0);
  });

  it("never infers hardware from a reading or conflicting devices", () => {
    applyRegistryList(handle, "device", [device, { ...device, id: "second" }], T0 + 1);
    applyRegistryList(handle, "entity", [{ id: "temperature", device_id: "second", entity_id: "sensor.sample" }], T0 + 2);
    linkEntity(handle, { assetId: id, registryId: "temperature", entityIdSnapshot: "sensor.sample", role: "primary" });
    expect(reportedProducts(handle.db).size).toBe(0);
    linkDevice(handle, { assetId: id, deviceId: device.id, role: "status" });
    expect(reportedProducts(handle.db).size).toBe(0);
    writeTx(handle.db, tx => tx.delete(assetHaLink).where(eq(assetHaLink.linkKind, "entity")).run());
    linkDevice(handle, { assetId: id, deviceId: "second", role: "status" });
    expect(reportedProducts(handle.db).size).toBe(0);
  });

  it("uses codes for discovery and keeps serials out of directory, import and search results", () => {
    linkDevice(handle, { assetId: id, deviceId: device.id });
    const find = (term: string) => JSON.stringify(searchRecords(handle.db, term, { kind: "equipment" }));
    expect(find("FV-030")).toContain("Home Assistant model");
    expect(find("Upstairs FV-030")).toContain("Home Assistant model");
    expect(find("Air fan")).toContain("Upstairs");
    expect(find("000FX")).not.toContain("Upstairs");
    expect(find(device.serial_number)).toContain("Serial number from Home Assistant");
    expect(find(device.serial_number)).not.toContain(device.serial_number);
    const list = listEquipment(handle.db, { nowMs: T0, batteryStaleHours: 24, batteryThresholdPct: 20 });
    expect(list.groups[0]?.rows[0]).toMatchObject({ modelCode: "FV-030", modelName: device.model });
    expect(JSON.stringify(list)).not.toContain(device.serial_number);
    const registry = browseRegistry(handle.db, { includeHidden: true, hideDead: false, includeIgnored: true, query: "" });
    expect(registry.deviceCount).toBe(1);
    expect(JSON.stringify(registry)).not.toContain(device.serial_number);
    expect(handle.db.select().from(haDevice).get()!.serialNumber).toBe(device.serial_number);
  });
});
