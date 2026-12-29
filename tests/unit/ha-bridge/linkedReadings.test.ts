import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { assetHaLink, haEntity, haReview } from "@/db/schema";
import { readCursorSeq, readOutboxAfter } from "@/server/events/outbox";
import { readSnapshot } from "@/server/ha/stateCache";
import { HaSocket } from "@/worker/ha/socket";
import { startHaBridge, type HaBridge } from "@/worker/haBridge";
import { seedUser, testDb } from "../../helpers/db";
import { FakeHa, ManualClock } from "../../helpers/fakeHa";
import { linkDevice, linkEntity, seedAsset } from "./fixtures";

const door = "binary_sensor.bedroom_door_sensor_contact";
const lamp = "light.test_lamp";
const supply = "sensor.ventilation_supply_air_temperature";
const boost = "switch.ventilation_boost";
const tick = 2_000;
const onBatterySignal = vi.fn();

let server: FakeHa;
let clock: ManualClock;
let handle: DbHandle;
let socket: HaSocket;
let bridge: HaBridge;
let assetId: string;

// Both replies can arrive in the same event-loop turn. The first barrier orders the
// messages, the second yields to getStates() parsing and the worker's cache commit.
async function drained() {
  await socket.send({ type: "get_services" });
  await socket.send({ type: "get_services" });
}
const reads = () => server.commandCount("get_states");
const state = (address: string) => readSnapshot(handle.db, [address])[0];
const contact = () => linkEntity(handle, { assetId, registryId: "reg_door_contact", entityIdSnapshot: door });

async function hold() {
  const reply = server.holdNextRead("get_states");
  clock.advance(2 * tick);
  await drained();
  expect(reads()).toBe(2);
  return reply;
}

beforeEach(async () => {
  server = await FakeHa.start();
  clock = new ManualClock();
  handle = testDb();
  assetId = seedAsset(handle, { name: "Test sensor" });
  server.registry.entities.push({
    id: "reg_lamp", device_id: "dev_door_sensor", entity_id: lamp, platform: "test", unique_id: "lamp",
  });
  server.registry.states.set(lamp, {
    entity_id: lamp, state: "on", attributes: { brightness: 128 },
    last_updated: new Date(clock.now() - 3_600_000).toISOString(),
  });
  socket = new HaSocket({
    url: server.url, token: server.token, pingIntervalMs: 1_000_000,
    deps: { now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, random: () => 1 },
  });
  bridge = startHaBridge({ handle, socket, clock, relistIntervalMs: 0, onBatterySignal });
  socket.start();
  await vi.waitFor(() => expect(socket.state).toBe("subscribed"), { timeout: 5000, interval: 10 });
  onBatterySignal.mockClear();
  expect(reads()).toBe(1);
});

afterEach(async () => {
  bridge.stop();
  socket.stop();
  await server.close();
  handle.close();
});

describe("new equipment readings", () => {
  it("coalesces a burst, writes only missing observations and remains idle after a note edit", async () => {
    const cursor = readCursorSeq(handle.db);
    clock.advance(3 * tick);
    const link = linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
    clock.advance(tick);
    linkEntity(handle, { assetId, registryId: "reg_door_contact", entityIdSnapshot: door, role: "status" });
    linkEntity(handle, { assetId, registryId: "reg_hrv_supply_temp", entityIdSnapshot: supply, role: "status" });
    linkEntity(handle, { assetId, registryId: "reg_hrv_boost", entityIdSnapshot: boost, role: "control" });
    clock.advance(tick);
    await drained();
    expect(reads()).toBe(1);
    const held = server.holdNextRead("get_states");
    clock.advance(tick);
    const respond = await held;
    clock.advance(4 * tick);
    await drained();
    expect(reads()).toBe(2);
    respond(true);
    await drained();
    expect(state(door)).toMatchObject({ registryId: "reg_door_contact", state: "off", observedAtMs: clock.now() });
    expect(state(lamp)).toMatchObject({ state: "on", attributes: { brightness: 128 }, observedAtMs: clock.now() });
    expect(state(supply)?.state).toBe("20.4");
    expect(state(boost)?.state).toBe("off");
    const keys = readOutboxAfter(handle.db, cursor).map(row => row.key).sort();
    expect(keys).toEqual([door, lamp, supply, boost].sort());
    expect(server.serviceCalls).toEqual([]);
    expect(onBatterySignal).not.toHaveBeenCalled();
    writeTx(handle.db, tx => {
      tx.update(assetHaLink).set({ notes: "changed", updatedAtMs: clock.now() }).where(eq(assetHaLink.id, link)).run();
    });
    clock.advance(12 * tick);
    await drained();
    expect(reads()).toBe(2);
  });

  it("skips a new link that already reported and refreshes an older observation after a repair", async () => {
    const id = contact();
    server.emitStateChanged(door, "on");
    await drained();
    bridge.flush();
    clock.advance(3 * tick);
    await drained();
    expect(state(door)?.state).toBe("on");
    expect(reads()).toBe(1);
    writeTx(handle.db, tx => {
      tx.update(assetHaLink).set({ linkState: "missing", linkStateChangedAtMs: clock.now() }).where(eq(assetHaLink.id, id)).run();
    });
    clock.advance(1);
    writeTx(handle.db, tx => {
      tx.update(assetHaLink).set({ linkState: "active", linkStateChangedAtMs: clock.now() }).where(eq(assetHaLink.id, id)).run();
    });
    clock.advance(2 * tick - 1);
    await drained();
    expect(reads()).toBe(2);
    expect(state(door)?.observedAtMs).toBe(clock.now());
  });

  it("does not fetch ignored devices, diagnostic, hidden, disabled, ignored or configuration entities", async () => {
    const user = seedUser(handle, { username: "test", name: "Test" });
    linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
    const direct = ["reg_hrv_filter_state", "reg_hrv_boost", "reg_hrv_supply_temp", "reg_hrv_extract_temp", "reg_hrv_exhaust_temp"];
    for (const registryId of direct) {
      const row = server.registry.entities.find(entry => entry.id === registryId)!;
      linkEntity(handle, { assetId, registryId, entityIdSnapshot: row.entity_id, role: "status" });
    }
    writeTx(handle.db, tx => {
      tx.insert(haReview).values([
        { kind: "device", registryId: "dev_door_sensor", updatedAtMs: clock.now(), updatedBy: user.id },
        { kind: "entity", registryId: "reg_hrv_exhaust_temp", updatedAtMs: clock.now(), updatedBy: user.id },
      ]).run();
      tx.update(haEntity).set({ entityCategory: "config" }).where(eq(haEntity.registryId, "reg_hrv_boost")).run();
      tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, "reg_hrv_supply_temp")).run();
      tx.update(haEntity).set({ disabledBy: "user" }).where(eq(haEntity.registryId, "reg_hrv_extract_temp")).run();
    });
    clock.advance(5 * tick);
    await drained();
    expect(reads()).toBe(1);
  });

  it("a newer change or deletion wins even after the coalescing buffer has flushed", async () => {
    linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
    const respond = await hold();
    server.emitStateChanged(door, "on");
    server.emitStateChanged(lamp, null);
    await drained();
    bridge.flush();
    const cursor = readCursorSeq(handle.db);
    respond(true);
    await drained();
    expect(state(door)?.state).toBe("on");
    expect(state(lamp)).toBeUndefined();
    expect(readCursorSeq(handle.db)).toBe(cursor);
  });

  it("drops the old response after an in-place retarget and never writes an unlinked reading", async () => {
    const id = contact();
    const respond = await hold();
    writeTx(handle.db, tx => {
      tx.update(assetHaLink).set({ haEntityRegistryId: "reg_hrv_supply_temp", linkStateChangedAtMs: clock.now() })
        .where(eq(assetHaLink.id, id)).run();
    });
    respond(true);
    await drained();
    expect(state(door)).toBeUndefined();
    expect(state(supply)).toBeUndefined();
    const second = server.holdNextRead("get_states");
    clock.advance(2 * tick);
    const reply = await second;
    writeTx(handle.db, tx => { tx.delete(assetHaLink).where(eq(assetHaLink.id, id)).run(); });
    reply(true);
    await drained();
    clock.advance(3 * tick);
    await drained();
    expect(state(supply)).toBeUndefined();
    expect(reads()).toBe(3);
  });

  it("rechecks visibility inside the cache transaction, even without a socket notification", async () => {
    linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
    const respond = await hold();
    writeTx(handle.db, tx => {
      tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, "reg_lamp")).run();
    });
    respond(true);
    await drained();
    expect(state(lamp)).toBeUndefined();
    expect(state(door)?.state).toBe("off");
  });

  it("rejects a reassigned address even when the equipment still links the same device", async () => {
    linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
    const respond = await hold();
    writeTx(handle.db, tx => {
      tx.update(haEntity).set({ removedAtMs: clock.now() }).where(eq(haEntity.registryId, "reg_lamp")).run();
      tx.insert(haEntity).values({
        registryId: "different_lamp", deviceId: "dev_door_sensor", entityId: lamp, domain: "light",
        firstSeenMs: clock.now(), lastSeenMs: clock.now(),
      }).run();
    });
    respond(true);
    await drained();
    expect(state(lamp)).toBeUndefined();
    expect(state(door)?.state).toBe("off");
  });

  it("waits for registry confirmation when a different owner takes the same address", async () => {
    contact();
    const respond = await hold();
    const row = server.registry.entities.find(entry => entry.id === "reg_door_contact")!;
    row.id = "reg_replacement";
    row.unique_id = "other_device";
    server.emitEvent("entity_registry_updated", { action: "remove", entity_id: door });
    server.emitEvent("entity_registry_updated", { action: "create", entity_id: door });
    await drained();
    expect(bridge.isEntityIdentityCurrent(door)).toBe(false);
    respond(true);
    await drained();
    expect(state(door)).toBeUndefined();
    clock.advance(tick);
    await drained();
    await drained();
    expect(bridge.isEntityIdentityCurrent(door)).toBe(true);
    expect(state(door)).toBeUndefined();
    clock.advance(4 * tick);
    await drained();
    expect(reads()).toBe(3); // Connect, held request, existing registry recovery only.
  });

  it("retries a failure once, never synthesizes missing states and keeps later links working", async () => {
    contact();
    const first = await hold();
    first(false);
    await drained();
    const held = server.holdNextRead("get_states");
    clock.advance(tick);
    const second = await held;
    second(false);
    await drained();
    clock.advance(10 * tick);
    await drained();
    expect(reads()).toBe(3);
    expect(state(door)).toBeUndefined();
    server.registry.states.delete(lamp);
    server.registry.states.get(supply)!.attributes.restored = true;
    server.registry.states.get(boost)!.state = "unavailable";
    for (const [registryId, entityIdSnapshot] of [["reg_lamp", lamp], ["reg_hrv_supply_temp", supply], ["reg_hrv_boost", boost]] as const) {
      linkEntity(handle, { assetId, registryId, entityIdSnapshot, role: "status" });
    }
    clock.advance(2 * tick);
    await drained();
    expect(state(door)).toBeUndefined();
    expect(state(lamp)).toBeUndefined();
    expect(state(supply)).toBeUndefined();
    expect(state(boost)?.state).toBe("unavailable");
    clock.advance(6 * tick);
    await drained();
    expect(reads()).toBe(4);
  });

  it("resumes new-link checks after one failed device registry refresh", async () => {
    const command = "config/device_registry/list";
    const held = server.holdNextRead(command);
    server.emitEvent("device_registry_updated", { action: "update", device_id: "dev_door_sensor" });
    await drained();
    linkEntity(handle, { assetId, registryId: "reg_hrv_supply_temp", entityIdSnapshot: supply });
    clock.advance(tick);
    (await held)(false);
    await drained();
    clock.advance(tick);
    await drained();
    expect(server.commandCount(command)).toBe(3);
    expect(reads()).toBe(1);
    clock.advance(2 * tick);
    await drained();
    expect(state(supply)?.state).toBe("20.4");
    expect(reads()).toBe(2);
  });

  it("retries only the addresses still missing after an error", async () => {
    linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
    const failed = await hold();
    failed(false);
    await drained();
    server.emitStateChanged(door, "on");
    await drained();
    bridge.flush();
    const cursor = readCursorSeq(handle.db);
    clock.advance(tick);
    await drained();
    expect(reads()).toBe(3);
    expect(state(lamp)?.state).toBe("on");
    expect(readOutboxAfter(handle.db, cursor).map(row => row.key)).toEqual([lamp]);
  });

  it("does not commit a held response after stop or rearm its polling timer", async () => {
    contact();
    const respond = await hold();
    bridge.stop();
    respond(true);
    await drained();
    clock.advance(5 * tick);
    await drained();
    expect(state(door)).toBeUndefined();
    expect(reads()).toBe(2);
  });

  it("leaves reconnect to the normal snapshot and establishes a new baseline", async () => {
    contact();
    const respond = await hold();
    server.registry.states.get(door)!.state = "on";
    server.dropAllClients();
    await vi.waitFor(() => expect(socket.state).toBe("backoff"), { timeout: 5000, interval: 10 });
    respond(true);
    clock.advance(socket.status.retryInMs ?? 1_000);
    await vi.waitFor(() => expect(socket.state).toBe("subscribed"), { timeout: 5000, interval: 10 });
    clock.advance(4 * tick);
    await drained();
    expect(state(door)?.state).toBe("on");
    expect(reads()).toBe(3);
  });
});
