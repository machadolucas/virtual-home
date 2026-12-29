import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { assetHaLink, conditionRule, conditionSignal, haDevice, haEntity, haEntityState, haReview } from "@/db/schema";
import { assetsForEntity } from "@/domain/assets";
import { resolveRule } from "@/domain/condition";
import { readBatteryReminders } from "@/server/queries/assets/batteryReminders";
import { readHaLinks } from "@/server/queries/assets/detail";
import { makeWorld, seedAsset, teardown, type World } from "../inventory/actionSetup";

vi.mock("server-only", () => ({}));

const stamp = { createdAtMs: 1, updatedAtMs: 1 };
const seen = { firstSeenMs: 1, lastSeenMs: 1 };
let world: World;
let assetId: string;
beforeEach(() => {
  world = makeWorld();
  assetId = seedAsset(world, { name: "Monitor" });
});
afterEach(() => teardown(world));

function source(key = "probe") {
  const deviceId = "device-" + key;
  const registryId = "level-" + key;
  const entityId = "sensor." + key + "_battery";
  writeTx(world.handle.db, tx => {
    tx.insert(haDevice).values({ deviceId, ...seen }).run();
    tx.insert(haEntity).values({ registryId, deviceId, entityId, domain: "sensor", ...seen }).run();
    tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, deviceId)).run();
  });
  return { deviceId, registryId, entityId };
}

function link(owner: string, reading: ReturnType<typeof source>, kind: "entity" | "device" = "entity") {
  const id = newId();
  writeTx(world.handle.db, tx => tx.insert(assetHaLink).values({
    id, assetId: owner, linkKind: kind, role: "status",
    haDeviceId: kind === "device" ? reading.deviceId : null,
    haEntityRegistryId: kind === "entity" ? reading.registryId : null, ...stamp,
  }).run());
  return id;
}

function rule(scope: "all_batteries" | "asset" | "entity", target?: string, enabled = true) {
  const id = newId();
  writeTx(world.handle.db, tx => tx.insert(conditionRule).values({
    id, name: "Low level", kind: "low_battery", scope, enabled, titleTemplate: "Replace cell",
    assetId: scope === "asset" ? target : null, haEntityRegistryId: scope === "entity" ? target : null,
    thresholdPct: 12, sustainMinutes: 5, ...stamp,
  }).run());
  return id;
}

function read() {
  const { db } = world.handle;
  return readBatteryReminders(db, assetId, readHaLinks(db, assetId));
}

it("matches worker precedence, keeping paused rules separate from the effective rule", () => {
  const { db } = world.handle;
  const reading = source();
  link(assetId, reading, "device");
  link(assetId, reading);
  rule("all_batteries", undefined, false);
  writeTx(db, tx => tx.insert(conditionRule).values({
    id: newId(), kind: "unavailable_device", assetId, scope: "asset", name: "Offline", titleTemplate: "Offline", ...stamp,
  }).run());
  expect(read()).toMatchObject([{ ownership: "this", eligible: true, rule: null, disabledRule: null }]);
  const check = (id: string, paused: string | null) => {
    expect(resolveRule(db, reading.registryId)?.rule.id).toBe(id);
    expect(read()).toMatchObject([{
      rule: { id, thresholdPct: 12, sustainMinutes: 5, clearThresholdPct: null, clearSustainMinutes: null },
      disabledRule: paused ? { id: paused } : null,
    }]);
  };
  const global = rule("all_batteries");
  const unitPaused = rule("asset", assetId, false);
  check(global, unitPaused);
  const local = rule("asset", assetId);
  const paused = rule("entity", reading.registryId, false);
  check(local, paused);
  const specific = rule("entity", reading.registryId);
  rule("entity", reading.registryId);
  check(specific, paused);
});

it("respects direct owners ahead of whole-device links and never assumes a shared reading belongs to this unit", () => {
  const { db } = world.handle;
  const reading = source();
  const other = seedAsset(world, { name: "Second monitor" });
  link(assetId, reading, "device");
  const otherLink = link(other, reading);
  const local = rule("asset", assetId);
  const remote = rule("asset", other);
  expect(assetsForEntity(db, reading.registryId, reading.deviceId)).toEqual([other]);
  expect(read()).toMatchObject([{ ownership: "other", ownerName: "Second monitor", rule: { id: remote } }]);
  const ownLink = link(assetId, reading);
  expect(read()).toMatchObject([{ ownership: "shared", ownerName: null, rule: null }]);
  writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "retired" }).where(eq(assetHaLink.id, otherLink)).run());
  expect(read()).toMatchObject([{ ownership: "this", ownerName: "Monitor", rule: { id: local } }]);
  writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, ownLink)).run());
  link(other, reading, "device");
  expect(read()).toMatchObject([{ ownership: "shared", ownerName: null }]);
});

it("keeps unavailable and stale readings distinct and ignores state cached under another address", () => {
  const { db } = world.handle;
  const reading = source();
  const id = link(assetId, reading);
  const { registryId, entityId } = reading;
  writeTx(db, tx => {
    tx.update(assetHaLink).set({ linkState: "renamed" }).where(eq(assetHaLink.id, id)).run();
    tx.insert(haEntityState).values({
      registryId, entityId: "sensor.previous", state: "0", lastChangedMs: 1, lastUpdatedMs: 1, observedAtMs: 1,
    }).run();
  });
  expect(read()).toMatchObject([{ state: null, name: entityId, stateLastUpdatedMs: null }]);
  writeTx(db, tx => tx.update(haEntityState).set({
    entityId, state: "unavailable", attributesJson: JSON.stringify({ friendly_name: "Cell" }),
  }).run());
  expect(read()).toMatchObject([{ state: "unavailable", name: "Cell", eligible: true, isStale: false }]);
  writeTx(db, tx => {
    tx.update(haEntityState).set({ state: "18" }).run();
    tx.insert(conditionSignal).values({
      haEntityRegistryId: registryId, rawState: "18", numericValue: 18, isValid: true, isStale: true,
      lastChangedMs: 1, lastUpdatedMs: 1, observedAtMs: 1,
    }).run();
  });
  expect(read()).toMatchObject([{ state: "18", isStale: true, stateLastUpdatedMs: 1 }]);
});

it("drops retired links and vanished or noncanonical readings, including stale record snapshots", () => {
  const { db } = world.handle;
  const reading = source();
  link(assetId, reading);
  const links = readHaLinks(db, assetId);
  writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "retired" }).run());
  expect(read()).toEqual([]);
  expect(readBatteryReminders(db, assetId, links)).toEqual([]);
  writeTx(db, tx => {
    tx.update(assetHaLink).set({ linkState: "active" }).run();
    tx.insert(haEntity).values({ registryId: "other", entityId: "sensor.other", deviceId: reading.deviceId, domain: "sensor", ...seen }).run();
    tx.update(haDevice).set({ canonicalBatteryEntityId: "other" }).run();
  });
  expect(read()).toEqual([]);
  link(assetId, reading, "device");
  expect(read()).toMatchObject([{ registryId: "other" }]);
  writeTx(db, tx => tx.update(haEntity).set({ removedAtMs: 2 }).where(eq(haEntity.registryId, "other")).run());
  expect(read()).toEqual([]);
  writeTx(db, tx => tx.update(haDevice).set({ removedAtMs: 2, canonicalBatteryEntityId: reading.registryId }).run());
  expect(read()).toEqual([]);
});

it("reads all sources in three queries and keeps hidden, disabled and ignored choices out of setup", () => {
  const { db, sqlite } = world.handle;
  const readings = Array.from({ length: 24 }, (_, i) => source("fixture_" + i));
  for (const reading of readings) link(assetId, reading, "device");
  writeTx(db, tx => {
    tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, readings[0]!.registryId)).run();
    tx.update(haEntity).set({ disabledBy: "user" }).where(eq(haEntity.registryId, readings[1]!.registryId)).run();
    tx.update(haDevice).set({ disabledBy: "user" }).where(eq(haDevice.deviceId, readings[2]!.deviceId)).run();
    const ignored = { ignored: true, updatedAtMs: 1, updatedBy: world.user.id };
    tx.insert(haReview).values([
      { kind: "device", registryId: readings[3]!.deviceId, ...ignored },
      { kind: "entity", registryId: readings[4]!.registryId, ...ignored },
    ]).run();
  });
  const links = readHaLinks(db, assetId);
  const prepare = vi.spyOn(sqlite, "prepare");
  try {
    expect(readBatteryReminders(db, assetId, [])).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    const rows = readBatteryReminders(db, assetId, links);
    expect(rows).toHaveLength(24);
    expect(rows.filter(row => !row.eligible).map(row => row.registryId)).toEqual(readings.slice(0, 5).map(row => row.registryId));
    expect(prepare.mock.calls.filter(([statement]) => /^select/i.test(statement))).toHaveLength(3);
  } finally {
    prepare.mockRestore();
  }
});
