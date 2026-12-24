/** Room thermostats, fans, the vacuum and lighting scenes: what may be sent, and what stays out. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ userId: { current: null as string | null } }));

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  return {
    UnauthorizedError,
    requireSession: async () => {
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "session" } };
    },
  };
});

import { eq } from "drizzle-orm";
import { GET, POST } from "@/app/api/equipment/[assetId]/controls/route";
import { GET as GET_SCENE_REQUEST } from "@/app/api/scenes/requests/[requestId]/route";
import { GET as GET_SCENES, POST as POST_SCENE } from "@/app/api/scenes/route";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  assetHaLink,
  haArea,
  haControlCommand,
  haDevice,
  haEntity,
  haEntityState,
  integrationStatus,
  location,
  locationMapping,
  type LocationMappingSource,
} from "@/db/schema";
import {
  assertSupportedCommand,
  capabilitiesForEntity,
  HA_CONTROL_DOMAINS,
  haBasicControlCommandSchema,
  haControlCommandSchema,
  isHaControlDomain,
  isLightingScene,
  serviceCallForCommand,
  type HaControlCommand,
} from "@/domain/haControl";
import { applyStates, interestingEntityIds } from "@/server/ha/stateCache";
import { drainOneHaControlCommand } from "@/worker/haControls";
import { makeWorld, seedAsset, teardown, type World } from "../inventory/actionSetup";

const T0 = 1_788_900_000_000;
const REQUEST_ID = "018fa9e0-1b2c-7abc-8def-0123456789ab";
const THERMOSTAT = {
  friendly_name: "Hall heating",
  temperature: 20.5,
  current_temperature: 19.8,
  hvac_action: "heating",
  hvac_modes: ["off", "heat", "eco_boost"],
  min_temp: 7,
  max_temp: 28,
  target_temp_step: 0.5,
  supported_features: 385,
};

let world: World;
let assetId: string;

beforeEach(() => {
  world = makeWorld();
  mocks.userId.current = world.user.id;
  assetId = seedAsset(world, { name: "Hall heating", category: "hvac" });
  writeTx(world.handle.db, (tx) => {
    tx.insert(integrationStatus)
      .values({ id: "ha", state: "subscribed", heartbeatAtMs: Date.now(), updatedAtMs: Date.now() })
      .onConflictDoUpdate({
        target: integrationStatus.id,
        set: { state: "subscribed", heartbeatAtMs: Date.now(), updatedAtMs: Date.now() },
      })
      .run();
  });
});

afterEach(() => {
  mocks.userId.current = null;
  teardown(world);
});

function seedEntity(entityId: string, state: string, attributes: Record<string, unknown>, linked = true): string {
  const registryId = newId();
  writeTx(world.handle.db, (tx) => {
    tx.insert(haEntity)
      .values({
        registryId,
        entityId,
        domain: entityId.slice(0, entityId.indexOf(".")),
        firstSeenMs: T0,
        lastSeenMs: T0,
      })
      .run();
    if (linked) {
      tx.insert(assetHaLink)
        .values({
          id: newId(),
          assetId,
          linkKind: "entity",
          haEntityRegistryId: registryId,
          role: "control",
          entityIdSnapshot: entityId,
          linkState: "active",
          createdAtMs: T0,
          updatedAtMs: T0,
        })
        .run();
    }
    tx.insert(haEntityState)
      .values({
        entityId,
        registryId,
        state,
        attributesJson: JSON.stringify(attributes),
        lastChangedMs: T0,
        lastUpdatedMs: T0,
        observedAtMs: T0,
      })
      .run();
  });
  return registryId;
}

function seedScene(options: {
  entityId: string;
  name?: string;
  platform?: string;
  manufacturer?: string;
  liveState?: string;
  mapping?: LocationMappingSource;
  room?: string;
}): string {
  const registryId = newId();
  const deviceId = newId();
  const areaId = `area-${options.room ?? options.entityId}`;
  writeTx(world.handle.db, (tx) => {
    tx.insert(haArea)
      .values({ areaId, name: `Area ${options.room ?? "x"}`, lastSeenMs: T0 })
      .onConflictDoNothing()
      .run();
    tx.insert(haDevice)
      .values({
        deviceId,
        name: "Lamps",
        manufacturer: options.manufacturer ?? "Zigbee2MQTT",
        areaId,
        firstSeenMs: T0,
        lastSeenMs: T0,
      })
      .run();
    tx.insert(haEntity)
      .values({
        registryId,
        entityId: options.entityId,
        domain: "scene",
        platform: options.platform ?? "mqtt",
        originalName: options.name ?? "Relax",
        deviceId,
        liveState: options.liveState ?? "unknown",
        firstSeenMs: T0,
        lastSeenMs: T0,
      })
      .run();
    if (options.room) {
      const locationId = `location-${options.room}`;
      tx.insert(location)
        .values({
          id: locationId,
          kind: "zone",
          parentId: world.propertyId,
          name: options.room,
          slug: options.room,
          modelNodeId: options.room,
          createdAtMs: T0,
          updatedAtMs: T0,
        })
        .onConflictDoNothing()
        .run();
      tx.insert(locationMapping)
        .values({
          id: newId(),
          haKind: "area",
          haId: areaId,
          locationId,
          source: options.mapping ?? "confirmed",
          createdAtMs: T0,
          updatedAtMs: T0,
        })
        .onConflictDoNothing()
        .run();
    }
  });
  return registryId;
}

const equipment = () => ({ params: Promise.resolve({ assetId }) });
const send = (registryId: string, command: unknown, requestId = REQUEST_ID) =>
  POST(new Request("http://example.test", { method: "POST", body: JSON.stringify({ requestId, registryId, command }) }), equipment());
const read = async (query = "") =>
  (await (await GET(new Request(`http://example.test/${query}`), equipment())).json()).entities as Record<string, unknown>[];
const sendScene = (registryId: string, requestId = REQUEST_ID, account?: string) =>
  POST_SCENE(
    new Request("http://example.test", {
      method: "POST",
      headers: account ? { "x-vh-control-account": account } : {},
      body: JSON.stringify({ requestId, registryId }),
    }),
    { params: Promise.resolve({}) },
  );

/** Lets the worker send what is queued and returns the calls Home Assistant would get. */
async function drain(): Promise<unknown[]> {
  const calls: unknown[] = [];
  while (
    await drainOneHaControlCommand({
      handle: world.handle,
      now: () => Date.now(),
      socket: {
        state: "subscribed",
        async callService(domain, service, serviceData, target) {
          calls.push([domain, service, serviceData, target]);
          return {};
        },
      },
    })
  );
  return calls;
}

describe("the command contract", () => {
  const room = capabilitiesForEntity("climate", THERMOSTAT);

  it("keeps locks, alarms and covers out for good", () => {
    for (const domain of ["lock", "alarm_control_panel", "cover", "siren", "valve", "button", "script", "automation"]) {
      expect(isHaControlDomain(domain)).toBe(false);
      expect(assertSupportedCommand(domain, room, { type: "turn_on" })).toBe("entity_domain");
      expect(assertSupportedCommand(domain, room, { type: "activate_scene" })).toBe("entity_domain");
    }
    expect(HA_CONTROL_DOMAINS).toEqual(["light", "switch", "climate", "fan", "vacuum"]);
  });

  it("never lets one kind take another kind's command", () => {
    const commands: HaControlCommand[] = [
      { type: "turn_on" },
      { type: "set_temperature", temperature: 20 },
      { type: "set_hvac_mode", mode: "heat" },
      { type: "set_speed", percentage: 50 },
      { type: "start" },
      { type: "pause" },
      { type: "return_home" },
      { type: "activate_scene" },
    ];
    const everything = {
      ...capabilitiesForEntity("light", {}),
      climate: room.climate,
      fan: { turnOn: true, turnOff: true, speed: true, stepPct: 1 },
      vacuum: { start: true, pause: true, returnHome: true },
    };
    const accepted = (domain: string) =>
      commands.filter((command) => assertSupportedCommand(domain, everything, command) === null).map((command) => command.type);
    expect(accepted("light")).toEqual(["turn_on"]);
    expect(accepted("switch")).toEqual(["turn_on"]);
    expect(accepted("climate")).toEqual(["set_temperature", "set_hvac_mode"]);
    expect(accepted("fan")).toEqual(["turn_on", "set_speed"]);
    expect(accepted("vacuum")).toEqual(["start", "pause", "return_home"]);
    expect(accepted("scene")).toEqual(["activate_scene"]);
  });

  it("offers a room thermostat its own limits and known modes", () => {
    expect(room.climate).toEqual({ minC: 7, maxC: 28, stepC: 0.5, target: true, modes: ["off", "heat"] });
    expect(assertSupportedCommand("climate", room, { type: "set_temperature", temperature: 28 })).toBeNull();
    expect(assertSupportedCommand("climate", room, { type: "set_temperature", temperature: 28.5 })).toBe("temperature_range");
    expect(assertSupportedCommand("climate", room, { type: "set_temperature", temperature: 6 })).toBe("temperature_range");
    expect(assertSupportedCommand("climate", room, { type: "set_hvac_mode", mode: "cool" })).toBe("hvac_mode");
  });

  it("takes a heat pump and a ventilation target as they report themselves", () => {
    const pump = capabilitiesForEntity("climate", {
      hvac_modes: ["off", "heat_cool", "cool", "heat", "fan_only", "dry", "auto"],
      min_temp: 10, max_temp: 31, target_temp_step: 1, supported_features: 425,
    });
    expect(pump.climate).toEqual({ minC: 10, maxC: 31, stepC: 1, target: true, modes: ["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"] });
    const supply = capabilitiesForEntity("climate", { hvac_modes: ["auto"], min_temp: 15, max_temp: 25, target_temp_step: 0.5, supported_features: 1 });
    expect(supply.climate).toEqual({ minC: 15, maxC: 25, stepC: 0.5, target: true, modes: ["auto"] });
  });

  it("refuses anything that can heat beyond a room", () => {
    for (const attributes of [
      { ...THERMOSTAT, max_temp: 110 },
      { ...THERMOSTAT, max_temp: 82, min_temp: 45 },
      { ...THERMOSTAT, max_temp: undefined },
      { ...THERMOSTAT, min_temp: undefined },
    ]) {
      const hot = capabilitiesForEntity("climate", attributes);
      expect(hot.climate).toBeNull();
      expect(assertSupportedCommand("climate", hot, { type: "set_temperature", temperature: 20 })).toBe("temperature");
      expect(assertSupportedCommand("climate", hot, { type: "set_hvac_mode", mode: "heat" })).toBe("hvac_mode");
      expect(assertSupportedCommand("climate", hot, { type: "set_hvac_mode", mode: "off" })).toBe("hvac_mode");
    }
    expect(haControlCommandSchema.safeParse({ type: "set_temperature", temperature: 60 }).success).toBe(false);
  });

  it("offers only what the device says it can do", () => {
    expect(capabilitiesForEntity("fan", { supported_features: 57, percentage_step: 20 }).fan).toEqual({ turnOn: true, turnOff: true, speed: true, stepPct: 20 });
    expect(capabilitiesForEntity("fan", { supported_features: 49, percentage_step: 0 }).fan).toEqual({ turnOn: true, turnOff: true, speed: true, stepPct: 1 });
    const fixed = capabilitiesForEntity("fan", { supported_features: 1 });
    expect(assertSupportedCommand("fan", fixed, { type: "set_speed", percentage: 40 })).toBeNull();
    expect(assertSupportedCommand("fan", fixed, { type: "turn_off" })).toBe("turn_off");
    expect(assertSupportedCommand("fan", fixed, { type: "turn_on" })).toBe("turn_on");
    expect(capabilitiesForEntity("vacuum", { supported_features: 13084 }).vacuum).toEqual({ start: true, pause: true, returnHome: true });
    expect(capabilitiesForEntity("vacuum", { supported_features: 8192 | 4 }).vacuum).toEqual({ start: true, pause: true, returnHome: false });
    expect(capabilitiesForEntity("vacuum", {}).vacuum).toEqual({ start: false, pause: false, returnHome: false });
  });

  it("keeps the older commands and AI clients as they were", () => {
    expect(haBasicControlCommandSchema.safeParse({ type: "set_temperature", temperature: 20 }).success).toBe(false);
    expect(haBasicControlCommandSchema.safeParse({ type: "activate_scene" }).success).toBe(false);
    expect(haBasicControlCommandSchema.safeParse({ type: "turn_on", brightness: 10 }).success).toBe(true);
    expect(assertSupportedCommand("switch", capabilitiesForEntity("switch", {}), { type: "turn_on", brightness: 10 })).toBe("switch_options");
  });

  it("maps each command to one Home Assistant service", () => {
    expect(serviceCallForCommand({ type: "set_temperature", temperature: 21.5 })).toEqual({ service: "set_temperature", serviceData: { temperature: 21.5 } });
    expect(serviceCallForCommand({ type: "set_hvac_mode", mode: "off" })).toEqual({ service: "set_hvac_mode", serviceData: { hvac_mode: "off" } });
    expect(serviceCallForCommand({ type: "set_speed", percentage: 40 })).toEqual({ service: "set_percentage", serviceData: { percentage: 40 } });
    expect(serviceCallForCommand({ type: "return_home" })).toEqual({ service: "return_to_base" });
    expect(serviceCallForCommand({ type: "activate_scene" })).toEqual({ service: "turn_on" });
  });

  it("trusts only scenes that a lighting bridge stores", () => {
    expect(isLightingScene("mqtt", "Zigbee2MQTT")).toBe(true);
    expect(isLightingScene("hue", "Signify")).toBe(true);
    expect(isLightingScene("homeassistant", null)).toBe(false);
    expect(isLightingScene("mqtt", "Someone else")).toBe(false);
  });
});

describe("heating, fans and the vacuum", () => {
  it("stay invisible to a client that does not ask for them", async () => {
    seedEntity("climate.hall", "heat", THERMOSTAT);
    seedEntity("switch.plug", "on", {});
    expect((await read()).map((entity) => entity.entityId)).toEqual(["switch.plug"]);
    expect((await read("?kinds=lock,alarm_control_panel")).map((entity) => entity.entityId)).toEqual(["switch.plug"]);
    const all = await read("?kinds=climate,fan,vacuum");
    expect(all.map((entity) => entity.entityId)).toEqual(["climate.hall", "switch.plug"]);
    expect(all[0]).toMatchObject({ state: "heat", available: true, climate: { targetC: 20.5, currentC: 19.8, action: "heating" } });
    expect(all[1]).not.toHaveProperty("climate");
  });

  it("send a temperature once, to the entity as it is called now", async () => {
    const registryId = seedEntity("climate.hall", "heat", THERMOSTAT);
    expect((await send(registryId, { type: "set_temperature", temperature: 21 })).status).toBe(202);
    expect((await send(registryId, { type: "set_temperature", temperature: 21 })).status).toBe(202);
    expect((await send(registryId, { type: "set_temperature", temperature: 22 })).status).toBe(409);
    writeTx(world.handle.db, (tx) => {
      tx.update(haEntity).set({ entityId: "climate.hallway" }).where(eq(haEntity.registryId, registryId)).run();
      tx.update(haEntityState).set({ entityId: "climate.hallway" }).where(eq(haEntityState.registryId, registryId)).run();
    });
    expect(await drain()).toEqual([["climate", "set_temperature", { temperature: 21 }, { entity_id: "climate.hallway" }]]);
  });

  it("refuse what the device cannot take, before anything is queued", async () => {
    const thermostat = seedEntity("climate.hall", "heat", THERMOSTAT);
    const sauna = seedEntity("climate.sauna", "off", { ...THERMOSTAT, max_temp: 110 });
    for (const [registryId, command] of [
      [thermostat, { type: "set_temperature", temperature: 30 }],
      [thermostat, { type: "turn_off" }],
      [sauna, { type: "set_hvac_mode", mode: "heat" }],
      [sauna, { type: "set_temperature", temperature: 25 }],
    ] as const) {
      expect((await send(registryId, command)).status).toBe(422);
    }
    expect((await send(thermostat, { type: "set_temperature", temperature: 90 })).status).toBe(400);
    expect(world.handle.db.select().from(haControlCommand).all()).toHaveLength(0);
  });

  it("check the limits again when the worker sends", async () => {
    const registryId = seedEntity("climate.hall", "heat", THERMOSTAT);
    await send(registryId, { type: "set_temperature", temperature: 27 });
    writeTx(world.handle.db, (tx) => {
      tx.update(haEntityState)
        .set({ attributesJson: JSON.stringify({ ...THERMOSTAT, max_temp: 24 }) })
        .where(eq(haEntityState.registryId, registryId))
        .run();
    });
    expect(await drain()).toEqual([]);
    expect(world.handle.db.select().from(haControlCommand).get()?.lastError).toBe("control_capability_changed");
  });

  it("never reach a lock, even one linked to the equipment", async () => {
    const lock = seedEntity("lock.front", "locked", {});
    expect(await read("?kinds=lock,climate")).toEqual([]);
    expect((await send(lock, { type: "turn_off" })).status).toBe(404);
    // Even a row written behind the API's back.
    expect(() =>
      writeTx(world.handle.db, (tx) => {
        tx.insert(haControlCommand)
          .values({
            id: newId(),
            requestId: REQUEST_ID,
            assetId,
            entityRegistryId: lock,
            entityIdSnapshot: "lock.front",
            domain: "lock",
            commandJson: JSON.stringify({ type: "turn_off" }),
            requestedBy: world.user.id,
            createdAtMs: Date.now(),
            expiresAtMs: Date.now() + 30_000,
          })
          .run();
      }),
    ).toThrow();
  });

  it("keep the attributes their controls need, and only for these kinds", () => {
    const climate = seedEntity("climate.hall", "heat", {});
    seedEntity("light.hall", "on", {});
    expect(interestingEntityIds(world.handle.db)).toContain("climate.hall");
    const state = (entityId: string) => ({
      entity_id: entityId,
      state: "heat",
      attributes: { ...THERMOSTAT, preset_modes: ["eco"] },
      last_changed: new Date(T0 + 1000).toISOString(),
      last_updated: new Date(T0 + 1000).toISOString(),
    });
    applyStates(world.handle, [state("climate.hall"), state("light.hall")] as never, T0 + 2000);
    const kept = (entityId: string) =>
      JSON.parse(
        world.handle.db.select().from(haEntityState).where(eq(haEntityState.entityId, entityId)).get()!.attributesJson!,
      ) as Record<string, unknown>;
    expect(kept("climate.hall")).toMatchObject({ hvac_modes: ["off", "heat", "eco_boost"], max_temp: 28, supported_features: 385 });
    expect(kept("climate.hall")).not.toHaveProperty("preset_modes");
    expect(kept("light.hall")).not.toHaveProperty("supported_features");
    expect(climate).toBeTruthy();
  });
});

describe("scenes", () => {
  it("come with the room their area is confirmed as", async () => {
    const relax = seedScene({ entityId: "scene.living_relax", name: "Relax", room: "r-living" });
    const guess = seedScene({ entityId: "scene.hall_bright", name: "Bright", room: "r-hall", mapping: "suggested" });
    seedScene({ entityId: "scene.leave_home", platform: "homeassistant" });
    seedScene({ entityId: "scene.other_mqtt", manufacturer: "Garage door" });
    const response = await GET_SCENES(new Request("http://example.test"), { params: Promise.resolve({}) });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    expect(body.connected).toBe(true);
    expect(body.scenes).toHaveLength(2);
    expect(body.scenes).toContainEqual({ registryId: relax, name: "Relax", roomId: "r-living", areaName: "Area r-living", available: true });
    expect(body.scenes).toContainEqual({ registryId: guess, name: "Bright", roomId: null, areaName: "Area r-hall", available: true });
    mocks.userId.current = null;
    expect((await GET_SCENES(new Request("http://example.test"), { params: Promise.resolve({}) })).status).toBe(401);
  });

  it("are used once, with a receipt only their requester can read", async () => {
    const registryId = seedScene({ entityId: "scene.living_relax", room: "r-living" });
    expect((await sendScene(registryId, REQUEST_ID, "someone-else")).status).toBe(403);
    expect((await sendScene(registryId)).status).toBe(202);
    expect((await sendScene(registryId)).status).toBe(202);
    const receipt = () =>
      GET_SCENE_REQUEST(new Request("http://example.test"), { params: Promise.resolve({ requestId: REQUEST_ID }) });
    expect(await (await receipt()).json()).toMatchObject({ registryId, status: "queued", observed: false });
    expect(await drain()).toEqual([["scene", "turn_on", undefined, { entity_id: "scene.living_relax" }]]);
    expect((await (await receipt()).json()).status).toBe("sent");
    mocks.userId.current = newId();
    expect((await receipt()).status).toBe(404);
  });

  it("stay out when they could hold anything", async () => {
    const homeMade = seedScene({ entityId: "scene.leave_home", platform: "homeassistant" });
    const gone = seedScene({ entityId: "scene.gone", liveState: "unavailable" });
    expect((await sendScene(homeMade)).status).toBe(404);
    expect((await sendScene(gone)).status).toBe(409);
    expect((await sendScene("missing")).status).toBe(404);
    // A bridge scene that turns into something else before the worker sends it.
    const swapped = seedScene({ entityId: "scene.swapped" });
    expect((await sendScene(swapped)).status).toBe(202);
    writeTx(world.handle.db, (tx) => {
      tx.update(haEntity).set({ platform: "homeassistant" }).where(eq(haEntity.registryId, swapped)).run();
    });
    expect(await drain()).toEqual([]);
    expect(world.handle.db.select().from(haControlCommand).get()?.lastError).toBe("control_entity_changed");
  });

  it("cannot be sent through equipment, nor equipment through scenes", async () => {
    const scene = seedScene({ entityId: "scene.living_relax", room: "r-living" });
    const plug = seedEntity("switch.plug", "on", {});
    expect((await send(scene, { type: "activate_scene" })).status).toBe(404);
    expect((await sendScene(plug)).status).toBe(404);
  });
});
