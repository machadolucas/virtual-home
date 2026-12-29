import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { type DbHandle, writeTx } from "@/db/client";
import { asset, assetHaLink, haDevice, haEntity } from "@/db/schema";
import { missingRepairSource, readRepairChoices } from "@/server/queries/assets/repair";
import { testDb } from "../../../helpers/db";
import { linkEntity, seedAsset, T0 } from "../../ha-bridge/fixtures";

vi.mock("server-only", () => ({}));
let handle: DbHandle;
beforeEach(() => { handle = testDb(); });
afterEach(() => handle.close());

describe("equipment replacement choices", () => {
  it("ranks strong integration evidence above a reused address and two possible functions, without linking by label", () => {
    const db = handle.db;
    const assetId = seedAsset(handle, { name: "Fixture meter" });
    writeTx(db, tx => {
      for (const id of ["meter", "unrelated"]) tx.insert(haDevice).values({deviceId: id, name: "Same device name", firstSeenMs: T0, lastSeenMs: T0}).run();
      const entries = [
        { registryId: "previous", entityId: "sensor.previous", uniqueId: "stable", removedAtMs: T0 },
        { registryId: "strong", entityId: "sensor.changed", uniqueId: "stable" },
        { registryId: "address", entityId: "sensor.previous", deviceId: "unrelated" },
        { registryId: "one", entityId: "sensor.one" }, { registryId: "two", entityId: "sensor.two" },
        { registryId: "hidden", entityId: "sensor.hidden", hiddenBy: "user" },
        { registryId: "disabled", entityId: "sensor.disabled", disabledBy: "user" },
        { registryId: "unrelated", entityId: "sensor.unrelated", deviceId: "unrelated" },
        { registryId: "different-domain", entityId: "number.other", domain: "number", uniqueId: "stable" },
        { registryId: "voltage", entityId: "sensor.voltage", deviceClass: "voltage", unitOfMeasurement: "V" },
      ];
      for (const entry of entries) tx.insert(haEntity).values({ name: "Same name", platform: "fixture", domain: "sensor", deviceId: "meter",
        deviceClass: "power", unitOfMeasurement: "W", firstSeenMs: T0, lastSeenMs: T0, ...entry }).run();
    });
    const linkId = linkEntity(handle, {assetId, registryId: "previous", entityIdSnapshot: "sensor.previous", role: "power"});
    writeTx(db, tx => tx.update(assetHaLink).set({linkState: "missing", platformSnapshot: "fixture",uniqueIdSnapshot: "stable"}).where(eq(assetHaLink.id, linkId)).run());
    const source = missingRepairSource(db,assetId,linkId)!;
    const initial = readRepairChoices(db,source);
    expect(initial.options.map(row => [row.id,row.evidence])).toEqual([["strong","integration"],["address","address"],["one","reading"],["two","reading"]]);
    expect(initial.options.some(row => row.suggested)).toBe(false);
    expect(readRepairChoices(db,source,{query: "sensor.unrelated"}).options).toEqual([expect.objectContaining({id: "unrelated",evidence: "search"})]);
    expect(readRepairChoices(db,source,{ selectedId: "hidden" }).options).toEqual([]);
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.id,linkId)).get()).toMatchObject({ linkState: "missing", haEntityRegistryId: "previous" });
  });

  it("keeps address-only identities and manual power choices explicit, and excludes superseded equipment", () => {
    const db = handle.db;
    const assetId = seedAsset(handle, { name: "Panel" });
    const replacement = seedAsset(handle, { name: "New panel" });
    writeTx(db, tx => {
      tx.insert(haDevice).values({ deviceId: "meter", firstSeenMs: T0, lastSeenMs: T0 }).run();
      for (const row of [
        { registryId: "old", entityId: "sensor.old", domain: "sensor", removedAtMs: T0 },
        { registryId: "sensor.fallback", entityId: "sensor.fallback", domain: "sensor", deviceClass: "power", unitOfMeasurement: "W" },
        { registryId: "switch", entityId: "switch.relay", domain: "switch" },
      ]) tx.insert(haEntity).values({ ...row, deviceId: "meter", firstSeenMs: T0, lastSeenMs: T0 }).run();
    });
    const linkId = linkEntity(handle, { assetId, registryId: "old", entityIdSnapshot: "sensor.old", role: "power" });
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run());
    const source = missingRepairSource(db, assetId, linkId)!;
    const { options } = readRepairChoices(db, source);
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({ id: "sensor.fallback", evidence: "reading" });
    expect(options[0]!.suggested).toBeUndefined();
    const relay = readRepairChoices(db, source, { query: "switch.relay" }).options[0]!;
    expect(relay.id).toBe("switch");
    expect(relay.suggested).toBeUndefined();
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: replacement }).where(eq(asset.id, assetId)).run());
    expect(missingRepairSource(db, assetId, linkId)).toBeUndefined();
  });
});
