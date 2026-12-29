import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  async function requireSession() {
    if (!session.id) throw new UnauthorizedError();
    return { user: { id: session.id } };
  }
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, assetHaLink, haDevice, haEntity, haEntityState, haReview, idempotencyKey } from "@/db/schema";
import { readEquipmentReadings } from "@/server/actions/ha/equipmentReadings";
import { applyStates } from "@/server/ha/stateCache";
import { writeIntegrationStatus } from "@/server/ha/status";
import { importReceiptKey } from "@/server/queries/ha/importSystemReview";
import { expectRefusal, makeWorld, seedAsset, teardown, unwrap, type World } from "../features/inventory/actionSetup";

const at = 1_800_000_000_000;
const hour = 3_600_000;
const deviceId = "test-device";
const firstSeenMs = at - 5 * 24 * hour;
let world: World;
let assetId: string;
let linkId: string;

function connect(id: string, registryId?: string, createdAtMs = at - hour) {
  const link = newId();
  writeTx(world.handle.db, tx => {
    tx.insert(assetHaLink).values({
      id: link, assetId: id, role: "status", createdAtMs, updatedAtMs: createdAtMs,
      ...(registryId ? { linkKind: "entity" as const, haEntityRegistryId: registryId }
        : { linkKind: "device" as const, haDeviceId: deviceId }),
    }).run();
  });
  return link;
}

function entity(entityId: string, patch: Partial<typeof haEntity.$inferInsert> = {}) {
  const registryId = "registry-" + entityId;
  writeTx(world.handle.db, tx => {
    tx.insert(haEntity).values({
      registryId, deviceId, entityId, domain: entityId.split(".")[0]!,
      firstSeenMs, lastSeenMs: at, ...patch,
    }).run();
  });
  return registryId;
}

function observe(address: string, state: string, attributes: Record<string, unknown> = {},
  observed = at - 500, updated = observed) {
  applyStates(world.handle, [{
    entity_id: address, state, attributes,
    last_changed: new Date(firstSeenMs).toISOString(), last_updated: new Date(updated).toISOString(),
  }], observed);
}

async function snapshot(ids = [assetId]) {
  return unwrap(await readEquipmentReadings({ accountId: world.user.id, ids }));
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(at);
  world = makeWorld();
  session.id = world.user.id;
  assetId = seedAsset(world, { name: "Garage meter" });
  writeTx(world.handle.db, tx => {
    tx.insert(haDevice).values({ deviceId, firstSeenMs, lastSeenMs: at }).run();
  });
  linkId = connect(assetId);
  writeIntegrationStatus(world.handle, { state: "subscribed", heartbeatAtMs: at, silent: true });
});

afterEach(() => {
  teardown(world);
  vi.restoreAllMocks();
});

describe("Check readings", () => {
  it("waits for a meter on a plug that already reports its switch, without guessing the meter's type", async () => {
    entity("switch.plug");
    observe("switch.plug", "on");
    entity("sensor.total", { stateClass: "total_increasing" });
    entity("sensor.charge", { deviceClass: "battery" });
    expect((await snapshot()).awaitingReadings).toBe(false);
    entity("sensor.plug");
    const first = await snapshot();
    expect(first.awaitingReadings).toBe(true);
    expect(first.readings.map(row => row.kind)).toEqual(["switch"]);
    observe("sensor.plug", "42", { device_class: "power", unit_of_measurement: "W" });
    const fresh = await snapshot();
    expect(fresh.awaitingReadings).toBe(false);
    expect(fresh.readings.map(row => row.kind)).toEqual(["power", "switch"]);
  });

  it("uses the worker cache, normalizes measurements and returns only safe public fields", async () => {
    entity("sensor.draw");
    observe("sensor.draw", "-0.125", {
      device_class: "power", unit_of_measurement: "kW", friendly_name: "Meter", battery_type: "private",
    });
    entity("sensor.low", { deviceClass: "power", unitOfMeasurement: "mW" });
    observe("sensor.low", "120");
    entity("sensor.zero", { deviceClass: "power", unitOfMeasurement: "W" });
    observe("sensor.zero", "0");
    entity("sensor.temp", { originalDeviceClass: "temperature", unitOfMeasurement: "°F" });
    observe("sensor.temp", "77");
    entity("sensor.local", { deviceClass: "temperature", unitOfMeasurement: "°C" });
    observe("sensor.local", "-3.5");
    entity("sensor.air", { deviceClass: "humidity", unitOfMeasurement: "%" });
    observe("sensor.air", "45.5");
    entity("switch.pump", { deviceClass: "outlet" });
    observe("switch.pump", "off");
    entity("light.work");
    observe("light.work", "on");
    for (const deviceClass of ["occupancy", "door", "window"]) {
      entity("binary_sensor." + deviceClass, { deviceClass });
      observe("binary_sensor." + deviceClass, "on");
    }
    const result = await snapshot();
    expect(result.units).toEqual([{ id: assetId, name: "Garage meter", room: "Example House · Autotalli" }]);
    expect(result).toMatchObject({ sampledAtMs: at, workerAlive: true, connected: true });
    expect(result.readings.find(row => row.address === "sensor.draw")).toEqual({
      name: "Meter", address: "sensor.draw", assetIds: [assetId], kind: "power",
      status: "available", value: -125, reportedAtMs: at - 500, updatedAtMs: at - 500,
    });
    expect(result.readings.map(row => [row.kind, row.value])).toEqual([
      ["door", "on"], ["occupancy", "on"], ["window", "on"], ["light", "on"],
      ["humidity", 45.5], ["power", -125], ["temperature", -3.5], ["power", 0.12],
      ["temperature", 25], ["power", 0], ["switch", "off"],
    ]);
    expect(JSON.stringify(result)).not.toMatch(/registry-|private|test-device/);
  });

  it("deduplicates direct and whole links and only includes requested, current physical owners", async () => {
    const registry = entity("light.work");
    const other = seedAsset(world);
    const omitted = seedAsset(world);
    const virtual = seedAsset(world);
    const unlinked = seedAsset(world, { locationId: null });
    const ineligible = [seedAsset(world, { status: "planned" }), seedAsset(world, { status: "removed" }),
      seedAsset(world, { category: "software" }), virtual];
    writeTx(world.handle.db, tx => {
      tx.update(asset).set({ isVirtual: true }).where(eq(asset.id, virtual)).run();
    });
    for (const id of [other, omitted, ...ineligible]) connect(id, registry);
    connect(assetId, registry, at - 10);
    observe("light.work", "off");
    const result = await snapshot([assetId, other, unlinked, ...ineligible]);
    expect(result.units.map(unit => unit.id).sort()).toEqual([assetId, other, unlinked].sort());
    expect(result.readings).toHaveLength(1);
    expect(result.readings[0]).toMatchObject({ assetIds: [assetId, other].sort(), value: "off" });
    const newOwner = seedAsset(world);
    connect(newOwner, registry, at - 100);
    expect((await snapshot([other, newOwner])).readings[0]).toMatchObject({
      status: "pending", value: null, reportedAtMs: null,
    });
    observe("light.work", "on", {}, at);
    expect((await snapshot([other, newOwner])).readings[0]?.value).toBe("on");
  });

  it("never substitutes a registry snapshot, a reused address or a cache entry from before repair", async () => {
    const old = entity("light.old");
    entity("light.pending", { liveState: "on", liveAtMs: at });
    entity("light.moved");
    entity("light.reused");
    entity("light.repaired");
    observe("light.old", "on", {}, at - 2 * hour);
    // Both samples are young enough to pass the link-time guard. Identity alone must disqualify them.
    observe("light.reused", "on", {}, at);
    observe("light.moved", "on", {}, at);
    observe("light.repaired", "on");
    writeTx(world.handle.db, tx => {
      tx.update(haEntityState).set({ registryId: old }).where(eq(haEntityState.entityId, "light.reused")).run();
      tx.update(haEntity).set({ entityId: "light.new" }).where(eq(haEntity.entityId, "light.moved")).run();
      tx.update(assetHaLink).set({ linkState: "renamed", linkStateChangedAtMs: at - 100 }).where(eq(assetHaLink.id, linkId)).run();
    });
    const result = await snapshot();
    expect(result.readings.map(row => row.address)).toEqual([
      "light.new", "light.old", "light.pending", "light.repaired", "light.reused",
    ]);
    for (const row of result.readings) expect(row).toMatchObject({ value: null, reportedAtMs: null, status: "pending" });
    observe("light.repaired", "off", {}, at);
    expect((await snapshot()).readings.filter(row => row.value !== null).map(row => row.address)).toEqual(["light.repaired"]);
  });

  it("supports a directly linked independent sensor and honors an explicit registry class override", async () => {
    const registry = entity("binary_sensor.gate", {
      deviceId: null, deviceClass: "door", originalDeviceClass: "opening",
    });
    connect(assetId, registry);
    observe("binary_sensor.gate", "off", { device_class: "door" });
    expect((await snapshot()).readings).toMatchObject([{ kind: "door", value: "off", status: "available" }]);
  });

  it("skips configuration, hidden, ignored, removed and disabled sources, including explicit links", async () => {
    for (const [slug, patch] of Object.entries({
      configuration: { entityCategory: "config" }, diagnostic: { entityCategory: "diagnostic" },
      hidden: { hiddenBy: "user" }, disabled: { disabledBy: "user" }, removed: { removedAtMs: at },
    })) connect(assetId, entity("switch." + slug, patch));
    entity("switch.weak", { registryId: "switch.weak" });
    connect(assetId, "switch.weak");
    const ignored = entity("switch.ignored");
    connect(assetId, ignored);
    const visible = entity("light.work");
    connect(assetId, visible);
    writeTx(world.handle.db, tx => {
      tx.insert(haReview).values({ kind: "entity", registryId: ignored, updatedBy: world.user.id, updatedAtMs: at }).run();
    });
    expect((await snapshot()).readings.map(row => row.address)).toEqual(["light.work"]);
    writeTx(world.handle.db, tx => {
      tx.insert(haReview).values({ kind: "device", registryId: deviceId, updatedBy: world.user.id, updatedAtMs: at }).run();
    });
    expect((await snapshot()).readings).toEqual([]);
    writeTx(world.handle.db, tx => {
      tx.update(haReview).set({ ignored: false }).where(eq(haReview.kind, "device")).run();
      tx.update(haDevice).set({ disabledBy: "user" }).run();
    });
    expect((await snapshot()).readings).toEqual([]);
  });

  it("rejects class and unit conflicts, misleading energy units and ambiguous binary states", async () => {
    const power = { deviceClass: "power", unitOfMeasurement: "W" };
    entity("sensor.energy", power);
    observe("sensor.energy", "1", { device_class: "energy" });
    entity("sensor.scale", power);
    observe("sensor.scale", "2", { unit_of_measurement: "kW" });
    entity("sensor.total", { ...power, stateClass: "total_increasing" });
    entity("sensor.big", { ...power, unitOfMeasurement: "MW" });
    entity("sensor.hours", { ...power, unitOfMeasurement: "kWh" });
    entity("sensor.incomplete", { deviceClass: "power" });
    entity("binary_sensor.opening", { deviceClass: "opening" });
    entity("binary_sensor.motion", { deviceClass: "motion" });
    entity("switch.outlet", { deviceClass: "power" });
    entity("light.wrong", { domain: "switch" });
    expect((await snapshot()).readings).toEqual([]);
  });

  it("never interprets missing, restored, future or malformed states as measurements", async () => {
    for (const [i, state] of ["unknown", "unavailable", " ", "0xA", "1e900", "51%", "101", "-1"].entries()) {
      const address = "sensor.air_" + i;
      entity(address, { deviceClass: "humidity", unitOfMeasurement: "%" });
      observe(address, state);
    }
    entity("light.restored");
    observe("light.restored", "off", { restored: true });
    entity("switch.restored", { liveRestored: true, liveAtMs: at });
    observe("switch.restored", "on");
    entity("light.future");
    observe("light.future", "off", {}, at + 10);
    entity("binary_sensor.open", { deviceClass: "window" });
    observe("binary_sensor.open", "true");
    const { readings } = await snapshot();
    expect(readings).toHaveLength(12);
    for (const row of readings) expect(row).toMatchObject({ value: null, reportedAtMs: null, status: "unavailable" });
  });

  it("keeps stale values distinct from worker observation time, HA connectivity and worker health", async () => {
    entity("sensor.room", { deviceClass: "temperature", unitOfMeasurement: "°C" });
    observe("sensor.room", "19", {}, at - 500, at - 2 * hour - 1);
    entity("binary_sensor.window", { deviceClass: "window" });
    observe("binary_sensor.window", "on", {}, at - 500, at - 24 * hour);
    entity("switch.fan");
    observe("switch.fan", "off", {}, at - 500, at - 6 * hour - 1);
    entity("light.desk");
    observe("light.desk", "off", {}, at - 500, at - 48 * hour);
    const result = await snapshot();
    expect(result.readings.map(row => [row.address, row.status])).toEqual([
      ["binary_sensor.window", "available"], ["light.desk", "available"],
      ["sensor.room", "stale"], ["switch.fan", "stale"],
    ]);
    expect(result.readings[2]).toMatchObject({ value: 19, reportedAtMs: at - 500, updatedAtMs: at - 2 * hour - 1 });
    writeIntegrationStatus(world.handle, { state: "disconnected", silent: true });
    const offline = await snapshot();
    expect(offline).toMatchObject({ connected: false, workerAlive: true });
    expect(offline.readings.every(row => row.status === "stale")).toBe(true);
    writeIntegrationStatus(world.handle, { state: "subscribed", heartbeatAtMs: at - hour, silent: true });
    expect(await snapshot()).toMatchObject({ connected: false, workerAlive: false });
  });

  it("authenticates, scopes and bounds the request before reading, even for replay-shaped input", async () => {
    const accountId = world.user.id;
    for (const ids of [[], [assetId, assetId], Array.from({ length: 501 }, (_, i) => String(i))]) {
      expect(expectRefusal(await readEquipmentReadings({ accountId, ids }))).toBe("invalid_request");
    }
    expect((await snapshot([assetId, ...Array.from({ length: 499 }, (_, i) => String(i))])).units).toHaveLength(1);
    const selection = { accountId, ids: [assetId] };
    expect(expectRefusal(await readEquipmentReadings({ ...selection, idempotencyKey: "test-key" }))).toBe("invalid_request");
    expect(expectRefusal(await readEquipmentReadings({ ...selection, accountId: "other" }))).toBe("ha_link_account_changed");
    session.id = null;
    expect(expectRefusal(await readEquipmentReadings(selection))).toBe("unauthorized");
  });

  it("resolves only the signed-in user's exact current import and performs no writes", async () => {
    const accountId = world.user.id;
    const requestId = "synthetic-import";
    const selection = { accountId, requestIds: [requestId], expectedCount: 1 };
    entity("light.work");
    observe("light.work", "on");
    writeTx(world.handle.db, tx => {
      tx.insert(idempotencyKey).values({
        key: importReceiptKey(accountId, requestId), userId: accountId, createdAtMs: at,
        responseJson: JSON.stringify({ payload: "a".repeat(64), result: { createdCount: 1, skipped: [] },
          units: [{ assetId, deviceId, linkId }] }),
      }).run();
    });
    const changes = () => world.handle.sqlite.prepare("select total_changes()").pluck().get();
    const before = changes();
    expect(unwrap(await readEquipmentReadings(selection))).toEqual(await snapshot());
    expect(expectRefusal(await readEquipmentReadings({ ...selection, ids: [assetId] }))).toBe("invalid_request");
    expect(expectRefusal(await readEquipmentReadings({ ...selection, expectedCount: 2 }))).toBe("ha_import_unavailable");
    expect(changes()).toBe(before);
    writeTx(world.handle.db, tx => {
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run();
    });
    expect(expectRefusal(await readEquipmentReadings(selection))).toBe("ha_import_unavailable");
    expect((await snapshot()).readings).toEqual([]);
  });
});
