/**
 * The bridge end to end: a real `ws` connection to the fake HA server, a real in-memory database
 * built by the real migrations, and a hand-cranked clock for the coalescing window.
 *
 * The assertions that matter are the ones about *volume*: a linked entity changing must produce
 * exactly one outbox row, an unlinked entity changing must produce none, and a dimmer sweep must
 * collapse. Get those wrong and the outbox grows at Home Assistant's event rate.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
import { haControlCommand } from "@/db/schema";
import { readCursorSeq, readOutboxAfter } from "@/server/events/outbox";
import { watchPhoneServices } from "@/worker/notifyDirectory";
import { phoneServices, storePhoneServices, PHONE_REFRESH_MS } from "@/server/ha/notifyDirectory";
import { readIntegrationStatus, writeIntegrationStatus } from "@/server/ha/status";
import { readSnapshot } from "@/server/ha/stateCache";
import { configureVentilationFeedback } from "@/server/ha/ventilationFeedback";
import { VENTILATION_POLL_MS } from "@/domain/ventilationFeedback";
import type { HaState } from "@/worker/ha/protocol";
import { startHaBridge, type HaBridge } from "@/worker/haBridge";
import { drainOneHaControlCommand } from "@/worker/haControls";
import { HaSocket, type HaSnapshot, type HaSocketOptions, type HaStatus } from "@/worker/ha/socket";
import { FakeHa, ManualClock, flush, waitFor } from "../../helpers/fakeHa";
import { seedUser, testDb } from "../../helpers/db";
import { linkEntity, one, rows, seedAsset, seedLocations } from "./fixtures";

const DOOR_CONTACT_ENTITY = "binary_sensor.bedroom_door_sensor_contact";
const SUPPLY_TEMP_ENTITY = "sensor.ventilation_supply_air_temperature";

let server: FakeHa;
let clock: ManualClock;
let handle: DbHandle;
const sockets: HaSocket[] = [];
const bridges: HaBridge[] = [];

function makeSocket(overrides: Partial<HaSocketOptions> = {}): HaSocket {
  const socket = new HaSocket({
    url: server.url,
    token: server.token,
    ...overrides,
    deps: {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      random: () => 1,
    },
  });
  sockets.push(socket);
  return socket;
}

function nextSnapshot(socket: HaSocket): Promise<HaSnapshot> {
  return waitFor<HaSnapshot>(
    (resolve) => {
      socket.on("snapshot", resolve);
      return () => {
        socket.off("snapshot", resolve);
      };
    },
    "snapshot",
  );
}

function nextState(socket: HaSocket, target: HaStatus["state"]): Promise<HaStatus> {
  if (socket.state === target) return Promise.resolve(socket.status);
  return waitFor<HaStatus>(
    (resolve) => {
      const listener = (status: HaStatus): void => {
        if (status.state === target) resolve(status);
      };
      socket.on("state", listener);
      return () => {
        socket.off("state", listener);
      };
    },
    `state '${target}'`,
  );
}

function start(options?: {
  onBatterySignal?: (registryId: string, raw: string, at: number) => void;
  fetchVentilationState?: (entityId: string) => Promise<HaState | null>;
}): { socket: HaSocket; bridge: HaBridge } {
  const socket = makeSocket();
  const bridge = startHaBridge({
    handle,
    socket,
    clock,
    coalesceMs: 250,
    // The safety-net re-list is exercised explicitly; leaving it armed would fire on every
    // clock.advance in the other tests.
    relistIntervalMs: 0,
    linkedReadingsIntervalMs: 0, // Separate fake-HA coverage in linkedReadings.test.ts.
    onBatterySignal: options?.onBatterySignal,
    fetchVentilationState: options?.fetchVentilationState,
    token: server.token,
  });
  bridges.push(bridge);
  return { socket, bridge };
}

beforeEach(async () => {
  server = await FakeHa.start();
  clock = new ManualClock();
  handle = testDb();
});

afterEach(async () => {
  for (const bridge of bridges.splice(0)) bridge.stop();
  for (const socket of sockets.splice(0)) socket.stop();
  await server.close();
  handle.close();
});

/**
 * The socket emits `snapshot` and only then subscribes (another round trip over the real
 * WebSocket) before it reports `subscribed`, which writes — and publishes — an integration-status
 * row. Tests that read the outbox cursor or count writes must start after that row, or it lands
 * inside their window: "expected 8 to be 7", or a burst that "splits" into two rows.
 */
async function subscribed(socket: HaSocket): Promise<void> {
  await nextState(socket, "subscribed");
  await flush();
}

/** Real ws I/O under a fake clock: allow generous wall-clock slack; the assertions are about counts, not timing. */
const settle = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 8000, interval: 25 });

describe("ha bridge", { retry: 2 }, () => {
  it("checks mobile services privately and never treats unavailable or stale lists as missing phones", async () => {
    const { socket } = start();
    const stop = watchPhoneServices(handle.db, socket, clock);
    try {
      socket.start();
      await subscribed(socket);
      const now = clock.now();
      await settle(() => expect(phoneServices(handle.db, now)).toEqual(server.notifyServices));
      const first = server.notifyServices[0]!;
      writeIntegrationStatus(handle, { atMs: now, heartbeatAtMs: now });
      expect(JSON.stringify(readOutboxAfter(handle.db, 0))).not.toContain(first);
      expect(JSON.stringify(readIntegrationStatus(handle.db))).not.toContain(first);
      storePhoneServices(handle.db, { notify: { mobile_app_fixture: { description: "Not retained" }, notify: {}, group: {} } }, now);
      expect(phoneServices(handle.db, now)).toEqual(["notify.mobile_app_fixture"]);
      expect(one<{ value: string }>(handle, "SELECT notify_directory AS value FROM integration_status")?.value).not.toContain("Not retained");
      const later = now + 2 * PHONE_REFRESH_MS;
      writeIntegrationStatus(handle, { atMs: later, heartbeatAtMs: later });
      expect(phoneServices(handle.db, later)).toBeNull();
      for (const malformed of [null, {}, { notify: { mobile_app_fixture: null } }]) {
        storePhoneServices(handle.db, malformed, later);
        expect(phoneServices(handle.db, later)).toBeNull();
      }
      storePhoneServices(handle.db, { notify: {} }, later);
      expect(phoneServices(handle.db, later)).toEqual([]);
      writeIntegrationStatus(handle, { state: "disconnected", atMs: later });
      expect(phoneServices(handle.db, later)).toBeNull();
    } finally { stop(); }
  });

  it("persists the registry, the interesting states and the status on connect", async () => {
    seedLocations(handle);
    const { socket } = start();
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();

    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_entity`)?.n).toBe(
      server.registry.entities.length,
    );
    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_device`)?.n).toBe(
      server.registry.devices.length,
    );
    expect(
      one<{ status: string }>(handle, `SELECT status FROM ha_sync_run ORDER BY started_at_ms`)
        ?.status,
    ).toBe("ok");

    // Only the canonical battery entities, since nothing is linked yet.
    expect(
      rows<{ entity_id: string }>(
        handle,
        `SELECT entity_id FROM ha_entity_state ORDER BY entity_id`,
      ).map((row) => row.entity_id),
    ).toEqual([
      "sensor.bedroom_door_sensor_battery",
      "sensor.lucas_iphone_battery_level",
      "sensor.marja_helenas_iphone_battery_level",
    ]);

    const status = readIntegrationStatus(handle.db);
    expect(status).toMatchObject({
      state: "subscribed",
      haVersion: server.haVersion,
      entityCount: server.registry.entities.length,
    });
    expect(status?.lastOkAtMs).not.toBeNull();

    // HA areas/floors matched our locations by name.
    expect(
      rows<{ ha_id: string; source: string }>(
        handle,
        `SELECT ha_id, source FROM location_mapping ORDER BY ha_id`,
      ),
    ).toEqual([
      { ha_id: "basement", source: "suggested" },
      { ha_id: "ground", source: "suggested" },
      { ha_id: "kitchen", source: "suggested" },
      { ha_id: "technical_room", source: "suggested" },
    ]);
  });

  it("publishes exactly one outbox row for a linked entity and none for an unlinked one", async () => {
    const { socket, bridge } = start();
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();

    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    linkEntity(handle, {
      assetId,
      registryId: "reg_door_contact",
      entityIdSnapshot: DOOR_CONTACT_ENTITY,
    });
    const seqBefore = readCursorSeq(handle.db);

    server.emitStateChanged(DOOR_CONTACT_ENTITY, "on");
    server.emitStateChanged(SUPPLY_TEMP_ENTITY, "21.9");
    await flush();

    // Nothing is written until the 250 ms coalescing window closes.
    expect(readCursorSeq(handle.db)).toBe(seqBefore);
    expect(bridge.pending).toBe(2);

    clock.advance(250);
    await flush();

    const published = readOutboxAfter(handle.db, seqBefore);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ topic: "ha.state", key: DOOR_CONTACT_ENTITY });
    expect(published[0]?.payload).toMatchObject({ state: "on" });

    // The unlinked ventilation sensor is not cached either.
    expect(
      one<{ n: number }>(
        handle,
        `SELECT count(*) AS n FROM ha_entity_state WHERE entity_id = ?`,
        SUPPLY_TEMP_ENTITY,
      )?.n,
    ).toBe(0);
  });

  it("withdraws a removed linked reading from connected viewers exactly once", async () => {
    const { socket } = start();
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    const assetId = seedAsset(handle, { name: "Fixture door contact" });
    linkEntity(handle, { assetId, registryId: "reg_door_contact", entityIdSnapshot: DOOR_CONTACT_ENTITY });
    server.emitStateChanged(DOOR_CONTACT_ENTITY, "on");
    await flush();
    clock.advance(250);
    expect(readSnapshot(handle.db, [DOOR_CONTACT_ENTITY])[0]?.state).toBe("on");
    const cursor = readCursorSeq(handle.db);
    for (let i = 0; i < 2; i++) {
      server.emitStateChanged(DOOR_CONTACT_ENTITY, null);
      await flush();
      clock.advance(250);
    }
    expect(readSnapshot(handle.db, [DOOR_CONTACT_ENTITY])).toEqual([]);
    expect(readOutboxAfter(handle.db, cursor)).toMatchObject([{
      topic: "ha.state", key: DOOR_CONTACT_ENTITY,
      payload: { state: "unavailable", removed: true, registryId: "reg_door_contact" },
    }]);
  });

  it("collapses a burst on one entity into a single row carrying the last value", async () => {
    const { socket } = start();
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();

    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    linkEntity(handle, {
      assetId,
      registryId: "reg_door_contact",
      entityIdSnapshot: DOOR_CONTACT_ENTITY,
    });
    const seqBefore = readCursorSeq(handle.db);

    for (let i = 0; i < 40; i += 1) {
      server.emitStateChanged(DOOR_CONTACT_ENTITY, i % 2 === 0 ? "on" : "off");
    }
    await flush();
    clock.advance(250);
    await flush();

    const published = readOutboxAfter(handle.db, seqBefore);
    expect(published).toHaveLength(1);
    expect(published[0]?.payload).toMatchObject({ state: "off" });
  });

  it("hands canonical battery readings to the injected callback, on snapshot and on change", async () => {
    const signals: { registryId: string; raw: string }[] = [];
    const { socket } = start({
      onBatterySignal: (registryId, raw) => {
        signals.push({ registryId, raw });
      },
    });
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();

    expect(signals.map((signal) => signal.registryId).sort()).toEqual([
      "reg_door_battery",
      "reg_lucas_battery_level",
      "reg_marja_battery_level",
    ]);
    expect(signals.find((signal) => signal.registryId === "reg_door_battery")?.raw).toBe("68");

    signals.length = 0;
    server.emitStateChanged("sensor.bedroom_door_sensor_battery", "12");
    // A non-canonical entity on the same device must not produce a battery signal.
    server.emitStateChanged("sensor.bedroom_door_sensor_battery_voltage", "2.4");
    await flush();
    clock.advance(250);
    await flush();

    expect(signals).toEqual([{ registryId: "reg_door_battery", raw: "12" }]);
  });

  it("applies a debounced registry re-list, records the rename and never trusts the event payload", async () => {
    const { socket } = start();
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();

    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    const linkId = linkEntity(handle, {
      assetId,
      registryId: "reg_door_contact",
      entityIdSnapshot: DOOR_CONTACT_ENTITY,
    });

    server.renameEntity("reg_door_contact", "binary_sensor.bedroom_door_contact");
    await flush();
    // The socket debounces the invalidation signal for 2 s, then re-lists.
    clock.advance(2_000);
    await flush();
    await flush();

    expect(
      one<{ entity_id: string }>(
        handle,
        `SELECT entity_id FROM ha_entity WHERE registry_id = 'reg_door_contact'`,
      )?.entity_id,
    ).toBe("binary_sensor.bedroom_door_contact");
    expect(
      one<{ new_entity_id: string; source: string }>(
        handle,
        `SELECT new_entity_id, source FROM ha_entity_rename`,
      ),
    ).toEqual({ new_entity_id: "binary_sensor.bedroom_door_contact", source: "registry_sync" });
    expect(
      one<{ link_state: string; entity_id_snapshot: string }>(
        handle,
        `SELECT link_state, entity_id_snapshot FROM asset_ha_link WHERE id = ?`,
        linkId,
      ),
    ).toEqual({
      link_state: "active",
      entity_id_snapshot: "binary_sensor.bedroom_door_contact",
    });
  });

  it("drops ambiguous readings while a slug is reassigned and ignores an obsolete registry reply", async () => {
    const { socket, bridge } = start();
    socket.start();
    await subscribed(socket);
    const assetId = seedAsset(handle, { name: "Fixture door contact" });
    linkEntity(handle, { assetId, registryId: "reg_door_contact", entityIdSnapshot: DOOR_CONTACT_ENTITY });
    server.emitStateChanged(DOOR_CONTACT_ENTITY, "on");
    await settle(() => expect(bridge.pending).toBe(1));
    clock.advance(250);
    expect(readSnapshot(handle.db, [DOOR_CONTACT_ENTITY])[0]?.state).toBe("on");
    const cursor = readCursorSeq(handle.db);

    server.emitStateChanged(DOOR_CONTACT_ENTITY, "unavailable");
    await settle(() => expect(bridge.pending).toBe(1));
    const firstRename = "binary_sensor.fixture_door_first";
    const finalSlug = "binary_sensor.fixture_door_final";
    const holdList = server.holdNextRead("config/entity_registry/list");
    server.renameEntity("reg_door_contact", firstRename);
    await settle(() => expect(bridge.isEntityIdentityCurrent(DOOR_CONTACT_ENTITY)).toBe(false));
    clock.advance(2_000);
    const staleReply = await holdList;

    server.renameEntity("reg_door_contact", finalSlug);
    const contact = server.registry.entities.find((entity) => entity.id === "reg_door_contact")!;
    server.registry.entities.push({ ...contact, entity_id: DOOR_CONTACT_ENTITY, id: "reg_fixture_replacement", unique_id: "fixture_replacement" });
    server.emitEvent("entity_registry_updated", { action: "create", entity_id: DOOR_CONTACT_ENTITY });
    server.emitStateChanged(DOOR_CONTACT_ENTITY, "on");
    server.emitStateChanged(finalSlug, "off");
    const battery = "sensor.bedroom_door_sensor_battery";
    server.emitStateChanged(battery, "50");
    await settle(() => expect(bridge.pending).toBe(1));
    clock.advance(250);
    expect(readOutboxAfter(handle.db, cursor)).toMatchObject([{ key: battery, payload: { state: "50" } }]);

    staleReply(true);
    await flush();
    expect(bridge.isEntityIdentityCurrent(DOOR_CONTACT_ENTITY)).toBe(false);
    expect(one<{ entity_id: string }>(handle, "SELECT entity_id FROM ha_entity WHERE registry_id = 'reg_door_contact'")?.entity_id)
      .toBe(DOOR_CONTACT_ENTITY);

    clock.advance(2_000);
    await settle(() => expect(readSnapshot(handle.db, [DOOR_CONTACT_ENTITY, firstRename, finalSlug])).toMatchObject([
      { entityId: finalSlug, registryId: "reg_door_contact", state: "off" },
    ]));
    expect(bridge.isEntityIdentityCurrent(DOOR_CONTACT_ENTITY)).toBe(true);
    const readings = readOutboxAfter(handle.db, cursor).filter((entry) => entry.topic === "ha.state" && entry.key !== battery);
    expect(readings).toMatchObject([
      { key: DOOR_CONTACT_ENTITY, payload: { registryId: "reg_door_contact", removed: true } },
      { key: finalSlug, payload: { registryId: "reg_door_contact", state: "off" } },
    ]);
  });

  it("withdraws a replaced reading and accepts newer state and deletion while recovery is outstanding", async () => {
    const { socket, bridge } = start();
    socket.start();
    await subscribed(socket);
    const assetId = seedAsset(handle, { name: "Fixture door contact" });
    linkEntity(handle, { assetId, registryId: "reg_door_contact", entityIdSnapshot: DOOR_CONTACT_ENTITY });
    server.emitStateChanged(DOOR_CONTACT_ENTITY, "off");
    await settle(() => expect(bridge.pending).toBe(1));
    clock.advance(250);
    const cursor = readCursorSeq(handle.db);

    const battery = "sensor.bedroom_door_sensor_battery";
    const renamedBattery = "sensor.fixture_renamed_battery";
    const heldStates = server.holdNextRead("get_states");
    server.renameEntity("reg_door_battery", renamedBattery);
    const index = server.registry.entities.findIndex((entity) => entity.id === "reg_door_contact");
    const original = server.registry.entities[index]!;
    server.registry.entities.splice(index, 1, { ...original, id: "reg_new_contact", unique_id: "new_contact" });
    server.emitEvent("entity_registry_updated", { action: "remove", entity_id: DOOR_CONTACT_ENTITY });
    server.emitEvent("entity_registry_updated", { action: "create", entity_id: DOOR_CONTACT_ENTITY });
    server.emitStateChanged(DOOR_CONTACT_ENTITY, "on");
    await settle(() => expect(bridge.isEntityIdentityCurrent(DOOR_CONTACT_ENTITY)).toBe(false));
    clock.advance(2_000);
    const respond = await heldStates;
    expect(bridge.isEntityIdentityCurrent(renamedBattery)).toBe(true);
    expect(readSnapshot(handle.db, [DOOR_CONTACT_ENTITY, battery])).toEqual([]);
    expect(readOutboxAfter(handle.db, cursor).filter((entry) => entry.topic === "ha.state")).toMatchObject([
      { key: DOOR_CONTACT_ENTITY, payload: { registryId: "reg_door_contact", removed: true } },
    ]);

    server.emitStateChanged(renamedBattery, "44");
    await settle(() => expect(bridge.pending).toBe(1));
    clock.advance(250);
    expect(readSnapshot(handle.db, [renamedBattery])[0]?.state).toBe("44");
    server.emitStateChanged(renamedBattery, null);
    await settle(() => expect(bridge.pending).toBe(1));
    clock.advance(250);
    expect(readSnapshot(handle.db, [renamedBattery])).toEqual([]);
    respond(true);
    await socket.getStates(); // Read round-trip after the held reply, so recovery has observed it.
    expect(readSnapshot(handle.db, [DOOR_CONTACT_ENTITY, renamedBattery])).toEqual([]);
    const readings = readOutboxAfter(handle.db, cursor).filter((entry) => entry.topic === "ha.state");
    expect(readings).toMatchObject([
      { key: DOOR_CONTACT_ENTITY, payload: { registryId: "reg_door_contact", removed: true } },
      { key: renamedBattery, payload: { registryId: "reg_door_battery", state: "44" } },
      { key: renamedBattery, payload: { registryId: "reg_door_battery", removed: true } },
    ]);
  });

  it("re-snapshots after the connection is dropped, and reports the outage in between", async () => {
    const { socket } = start();
    const firstSnapshot = nextSnapshot(socket);
    socket.start();
    await firstSnapshot;
    await subscribed(socket);
    await flush();
    expect(readIntegrationStatus(handle.db)?.state).toBe("subscribed");
    const runsBefore = one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)!.n;

    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    linkEntity(handle, {
      assetId,
      registryId: "reg_door_contact",
      entityIdSnapshot: DOOR_CONTACT_ENTITY,
    });

    // The state moved while we were away: this is exactly what a re-snapshot exists for.
    server.registry.states.set(DOOR_CONTACT_ENTITY, {
      entity_id: DOOR_CONTACT_ENTITY,
      state: "on",
      attributes: { friendly_name: "Contact", device_class: "door" },
      last_changed: new Date(clock.now()).toISOString(),
      last_updated: new Date(clock.now()).toISOString(),
    });

    const secondSnapshot = nextSnapshot(socket);
    server.dropAllClients();

    const backoff = await nextState(socket, "backoff");
    expect(readIntegrationStatus(handle.db)?.state).toBe("disconnected");

    clock.advance(backoff.retryInMs ?? 1_000);
    await nextState(socket, "subscribed");
    await secondSnapshot;
    await flush();

    expect(server.connectionCount).toBe(2);
    await settle(() => {
      expect(readIntegrationStatus(handle.db)).toMatchObject({
        state: "subscribed",
        reconnectCount: 1,
      });
    });
    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)!.n).toBe(
      runsBefore + 1,
    );
    expect(
      one<{ state: string }>(
        handle,
        `SELECT state FROM ha_entity_state WHERE entity_id = ?`,
        DOOR_CONTACT_ENTITY,
      )?.state,
    ).toBe("on");
    // The reconnect snapshot published the state the browser missed.
    expect(
      readOutboxAfter(handle.db, 0).filter((row) => row.key === DOOR_CONTACT_ENTITY),
    ).not.toHaveLength(0);
  });

  it("runs the hourly re-list safety net and keeps rescheduling", async () => {
    // The heartbeat is parked far out of the way: advancing an hour of fake time would otherwise
    // trip two pong timeouts (the pongs need real I/O) and take the socket down first.
    const socket = makeSocket({ pingIntervalMs: 10_000_000 });
    const bridge = startHaBridge({
      handle,
      socket,
      clock,
      coalesceMs: 250,
      relistIntervalMs: 3_600_000,
      linkedReadingsIntervalMs: 0,
      token: server.token,
    });
    bridges.push(bridge);

    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();
    const runsBefore = one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)!.n;

    clock.advance(3_600_000);

    // One `ha_sync_run` for all four registries, not four.
    await settle(() => {
      expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)!.n).toBe(
        runsBefore + 1,
      );
    });

    // And it re-arms itself — once the re-list promise settles, which is after the row above is
    // written. Advancing before that would schedule the next run an hour after the advance.
    await settle(() => expect(clock.nextDueInMs).toBeLessThanOrEqual(3_600_000));
    clock.advance(3_600_000);
    await settle(() => {
      expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)!.n).toBe(
        runsBefore + 2,
      );
    });
  });

  it("stop() detaches: later HA events change nothing", async () => {
    const { socket, bridge } = start();
    const snapshotSeen = nextSnapshot(socket);
    socket.start();
    await snapshotSeen;
    await subscribed(socket);
    await flush();

    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    linkEntity(handle, {
      assetId,
      registryId: "reg_door_contact",
      entityIdSnapshot: DOOR_CONTACT_ENTITY,
    });
    const seqBefore = readCursorSeq(handle.db);

    bridge.stop();
    bridge.stop(); // idempotent

    server.emitStateChanged(DOOR_CONTACT_ENTITY, "on");
    await flush();
    clock.advance(1_000);
    await flush();

    expect(readCursorSeq(handle.db)).toBe(seqBefore);
    expect(bridge.pending).toBe(0);
  });

  it("records auth failure without leaking the token", async () => {
    server.setToken(false);
    const { socket } = start();
    const failed = nextState(socket, "auth_failed");
    socket.start();
    await failed;
    await flush();

    const status = readIntegrationStatus(handle.db);
    expect(status?.state).toBe("auth_failed");
    expect(status?.lastError ?? "").not.toContain(server.token);
  });
});

it("polls only the configured fan sensors and publishes a fresh unchanged report or a missing reading", async () => {
  const deviceId = server.registry.devices[0]!.id;
  const bindings = [
    { entityId: "sensor.fixture_supply_output", registryId: "fixture-supply-registry", state: "40" },
    { entityId: "sensor.fixture_extract_output", registryId: "fixture-extract-registry", state: "66" },
  ];
  for (const { entityId, registryId, state } of bindings) {
    server.registry.entities.push({
      entity_id: entityId, id: registryId, unique_id: registryId, platform: "fixture", device_id: deviceId,
    });
    const originalUpdate = new Date(clock.now() - 600_000).toISOString();
    server.registry.states.set(entityId, {
      entity_id: entityId, state, attributes: { unit_of_measurement: "%" },
      last_updated: originalUpdate, last_reported: originalUpdate,
    });
  }
  const fetchVentilationState = vi.fn(async (entityId: string) => {
    const state = server.registry.states.get(entityId);
    return state ? { ...state, last_reported: new Date(clock.now()).toISOString() } : null;
  });
  const { socket } = start({ fetchVentilationState });
  socket.start();
  await subscribed(socket);
  expect(readSnapshot(handle.db, bindings.map(({ entityId }) => entityId))).toEqual([]);
  expect(() => configureVentilationFeedback(handle, {
    supply: bindings[0]!.registryId, extract: bindings[0]!.registryId, staleAfterSeconds: 180,
  })).toThrow();
  configureVentilationFeedback(handle, {
    supply: bindings[0]!.registryId, extract: bindings[1]!.registryId, staleAfterSeconds: 180,
  });

  const cursor = readCursorSeq(handle.db);
  clock.advance(VENTILATION_POLL_MS);
  await flush();
  expect(fetchVentilationState.mock.calls).toEqual(bindings.map(({ entityId }) => [entityId]));
  for (const binding of bindings) {
    expect(readSnapshot(handle.db, [binding.entityId])[0]).toMatchObject({
      state: binding.state, registryId: binding.registryId,
      lastReportedMs: clock.now(), observedAtMs: clock.now(),
    });
    expect(readOutboxAfter(handle.db, cursor)).toContainEqual(expect.objectContaining({
      topic: "ha.state", key: binding.entityId, payload: expect.objectContaining({
        state: binding.state, registryId: binding.registryId, lastReported: clock.now(), observedAt: clock.now(),
      }),
    }));
  }

  server.registry.states.delete(bindings[0]!.entityId);
  const cursorAfterRead = readCursorSeq(handle.db);
  clock.advance(VENTILATION_POLL_MS);
  await flush();
  expect(readSnapshot(handle.db, [bindings[0]!.entityId])).toEqual([]);
  expect(readOutboxAfter(handle.db, cursorAfterRead)).toContainEqual(expect.objectContaining({
    topic: "ha.state", key: bindings[0]!.entityId, payload: expect.objectContaining({ state: "unavailable" }),
  }));
});

it("keeps the unaffected fan live when a registry refresh fails during a focused read", async () => {
  const deviceId = server.registry.devices[0]!.id;
  const oldSupply = "sensor.fixture_supply";
  const newSupply = "sensor.fixture_supply_renamed";
  const extract = "sensor.fixture_extract";
  const supplyId = "fixture-supply";
  const extractId = "fixture-extract";
  for (const [entityId, registryId] of [[oldSupply, supplyId], [extract, extractId]] as const) {
    server.registry.entities.push({ entity_id: entityId, id: registryId, unique_id: registryId, platform: "fixture", device_id: deviceId });
    server.registry.states.set(entityId, {
      entity_id: entityId, state: "40", attributes: { unit_of_measurement: "%" },
      last_updated: new Date(clock.now()).toISOString(),
    });
  }
  let finishSupply!: (state: HaState) => void;
  const heldSupply = new Promise<HaState>((resolve) => { finishSupply = resolve; });
  const fetchVentilationState = vi.fn(async (entityId: string) => {
    if (entityId === oldSupply) return heldSupply;
    return server.registry.states.get(entityId) ?? null;
  });
  const { socket, bridge } = start({ fetchVentilationState });
  socket.start();
  await subscribed(socket);
  configureVentilationFeedback(handle, { supply: supplyId, extract: extractId, staleAfterSeconds: 180 });
  const cursor = readCursorSeq(handle.db);
  clock.advance(VENTILATION_POLL_MS);
  await settle(() => expect(fetchVentilationState).toHaveBeenCalledWith(oldSupply));

  const heldList = server.holdNextRead("config/entity_registry/list");
  server.renameEntity(supplyId, newSupply);
  await settle(() => expect(bridge.isEntityIdentityCurrent(oldSupply)).toBe(false));
  clock.advance(2_000);
  const respond = await heldList;
  const failureSeen = waitFor<Error>((resolve) => {
    socket.on("error", resolve);
    return () => socket.off("error", resolve);
  }, "the failed registry listing");
  respond(false);
  await failureSeen;
  finishSupply({ entity_id: oldSupply, state: "99", attributes: { unit_of_measurement: "%" } });
  await settle(() => expect(readSnapshot(handle.db, [extract])[0]?.registryId).toBe(extractId));
  expect(bridge.isEntityIdentityCurrent(oldSupply)).toBe(false);
  expect(bridge.isEntityIdentityCurrent(extract)).toBe(true);
  expect(readSnapshot(handle.db, [oldSupply])).toEqual([]);
  expect(readOutboxAfter(handle.db, cursor).filter((entry) => entry.topic === "ha.state"))
    .toMatchObject([{ key: extract, payload: { registryId: extractId, state: "40" } }]);

  clock.advance(2_000);
  await settle(() => expect(readSnapshot(handle.db, [newSupply])[0]).toMatchObject({ registryId: supplyId, state: "40" }));
  expect(bridge.isEntityIdentityCurrent(oldSupply)).toBe(true);
});

it("declines a queued control for a reassigned slug while an unrelated control still runs", async () => {
  const oldSlug = "light.fixture_original";
  const renamedSlug = "light.fixture_renamed";
  const otherSlug = "light.fixture_other";
  const originalId = "fixture-control-original";
  const otherId = "fixture-control-other";
  for (const [entityId, registryId] of [[oldSlug, originalId], [otherSlug, otherId]] as const) {
    server.registry.entities.push({ entity_id: entityId, id: registryId, unique_id: registryId, platform: "fixture" });
  }
  const { socket, bridge } = start();
  socket.start();
  await subscribed(socket);
  const member = seedUser(handle, { username: "fixture-user", name: "Fixture user" });
  const assetId = seedAsset(handle, { name: "Fixture lights" });
  linkEntity(handle, { assetId, registryId: originalId, entityIdSnapshot: oldSlug, role: "control" });
  linkEntity(handle, { assetId, registryId: otherId, entityIdSnapshot: otherSlug, role: "control" });
  server.emitStateChanged(oldSlug, "off");
  server.emitStateChanged(otherSlug, "off");
  await settle(() => expect(bridge.pending).toBe(2));
  clock.advance(250);

  function queue(registryId: string, slug: string, offset = 0): string {
    const id = newId();
    writeTx(handle.db, (tx) => tx.insert(haControlCommand).values({
      id, requestId: newId(), assetId, entityRegistryId: registryId, entityIdSnapshot: slug,
      domain: "light", commandJson: JSON.stringify({ type: "turn_on" }), requestedBy: member.id,
      createdAtMs: clock.now() + offset, expiresAtMs: clock.now() + 15_000,
    }).run());
    return id;
  }
  const stale = queue(originalId, oldSlug);
  const unaffected = queue(otherId, otherSlug, 1);
  server.renameEntity(originalId, renamedSlug);
  server.registry.entities.push({ entity_id: oldSlug, id: "fixture-control-replacement", unique_id: "replacement", platform: "fixture" });
  server.emitEvent("entity_registry_updated", { action: "create", entity_id: oldSlug });
  await settle(() => expect(bridge.isEntityIdentityCurrent(oldSlug)).toBe(false));

  const drain = () => drainOneHaControlCommand({ handle, socket, isEntityIdentityCurrent: bridge.isEntityIdentityCurrent, now: clock.now });
  const status = (id: string) => one(handle, "SELECT state, last_error FROM ha_control_command WHERE id = ?", id);
  expect(await drain()).toBe(true);
  expect(status(stale)).toEqual({ state: "failed", last_error: "control_entity_changed" });
  expect(server.serviceCalls).toEqual([]);
  expect(await drain()).toBe(true);
  expect(status(unaffected)).toEqual({ state: "sent", last_error: null });
  expect(server.serviceCalls.map((call) => call.target)).toEqual([{ entity_id: otherSlug }]);

  clock.advance(2_000);
  await settle(() => expect(bridge.isEntityIdentityCurrent(oldSlug)).toBe(true));
  expect(await drain()).toBe(false);
  const newRequest = queue(originalId, renamedSlug);
  expect(await drain()).toBe(true);
  expect(status(newRequest)).toEqual({ state: "sent", last_error: null });
  expect(server.serviceCalls.map((call) => call.target)).toEqual([{ entity_id: otherSlug }, { entity_id: renamedSlug }]);
});
