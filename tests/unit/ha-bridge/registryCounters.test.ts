/**
 * The two counters the import browser's toggles describe themselves with.
 *
 * They are separate numbers because the remedies are different: a device hidden for exposing only
 * disabled/hidden entities is a filter preference, while a device hidden for exposing
 * nothing live is a stale registry entry to clean up in Home Assistant, or hardware that is
 * currently offline. Counting a dead device as both made the first toggle claim the second one's
 * devices when most of them were stale instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

// `src/server/queries/**` carries the `server-only` guard, which throws outside a server component.
vi.mock("server-only", () => ({}));

import { writeTx, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
import { haDevice, haEntity, haEntityRename } from "@/db/schema";
import { applyRegistryList, applySnapshot } from "@/server/ha/registryCache";
import {
  browseRegistry,
  listLinkableEntities,
  readDeviceEntities,
} from "@/server/queries/ha/registry";
import { buildSampleRegistry, type FakeRegistry } from "../../helpers/fakeHa";
import { seedUser, testDb } from "../../helpers/db";
import { changeHaReview } from "@/server/services/haReview";
import { T0, snapshotOf } from "./fixtures";

/** Rewrite one entity's state so it looks like a leftover registry entry. */
function makeRestored(registry: FakeRegistry, entityId: string): void {
  const state = registry.states.get(entityId);
  if (!state) return;
  registry.states.set(entityId, {
    ...state,
    state: "unavailable",
    attributes: { ...state.attributes, restored: true },
  });
}

let handle: DbHandle;
let registry: FakeRegistry;

beforeEach(() => {
  handle = testDb();
  registry = buildSampleRegistry();
});

afterEach(() => {
  handle.close();
});

describe("browseRegistry counters", () => {
  const search = (query: string, includeHidden = false, includeIgnored = false) =>
    browseRegistry(handle.db, { query, includeHidden, includeIgnored }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices));

  it("finds a reading by exact current address or partial name and explains mixed device searches", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const registryId = "reg_lucas_battery_level";
    writeTx(handle.db, tx => {
      tx.update(haEntity).set({ name: "Lämpömittari", entityId: "sensor.room" }).where(eq(haEntity.registryId, registryId)).run();
    });
    expect(search("lampomi   APPLE")).toMatchObject([
      { deviceId: "dev_lucas_iphone", matchedReading: "Lämpömittari · sensor.room", matchedReadingRegistryId: registryId },
    ]);
    expect(search("SENSOR.ROOM")).toMatchObject([{
      deviceId: "dev_lucas_iphone", matchedReading: "sensor.room", matchedReadingRegistryId: registryId,
    }]);
    expect(search("sensor.roo")).toHaveLength(0);
    expect(search("sensor.lucas_iphone_battery_level")).toHaveLength(0);
    expect(search("apple   lucas")).toMatchObject([{
      deviceId: "dev_lucas_iphone", matchedReading: null, matchedReadingRegistryId: null,
    }]);
    writeTx(handle.db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, registryId)).run());
    expect(search("lampomi")).toHaveLength(0);
    expect(search("lampomi", true)).toHaveLength(1);
    const user = seedUser(handle, { username: "reviewer", name: "Fixture reviewer" });
    writeTx(handle.db, tx => changeHaReview(tx, user.id, [{ kind: "entity", registryId }], true));
    expect(search("sensor.room", true)).toHaveLength(0);
    expect(search("sensor.room", true, true)).toHaveLength(1);
  });

  it("pins a unique visible reading, keeps broad matches neutral and leaves review keys independent of search", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const level = "reg_lucas_battery_level";
    const state = "reg_lucas_battery_state";
    const address = "sensor.lucas_iphone_battery_state";
    writeTx(handle.db, tx => {
      tx.update(haEntity).set({ name: "Cell probe A" }).where(eq(haEntity.registryId, level)).run();
      tx.update(haEntity).set({ name: "Cell probe B" }).where(eq(haEntity.registryId, state)).run();
    });
    const reviewKey = search("apple lucas")[0]!.reviewKey;
    expect(search("apple probe")).toMatchObject([{
      matchedReading: "Cell probe A · sensor.lucas_iphone_battery_level", matchedReadingRegistryId: null, reviewKey,
    }]);
    expect(search(`apple probe ${address}`)).toMatchObject([{
      matchedReading: `Cell probe B · ${address}`, matchedReadingRegistryId: state, reviewKey,
    }]);
    expect(search("apple probe state")).toMatchObject([{ matchedReadingRegistryId: state, reviewKey }]);
    writeTx(handle.db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, level)).run());
    expect(search("apple probe")).toMatchObject([{ matchedReadingRegistryId: state }]);
    expect(search("apple probe", true)).toMatchObject([{ matchedReadingRegistryId: null }]);
  });

  it("resolves a former address to one visible reading and keeps mixed terms on that reading", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const registryId = "reg_lucas_battery_level";
    const sibling = "reg_lucas_battery_state";
    const oldEntityId = "sensor.former_probe";
    const address = "sensor.lucas_iphone_battery_level";
    writeTx(handle.db, tx => {
      tx.update(haEntity).set({ name: "Lämpömittari" }).where(eq(haEntity.registryId, registryId)).run();
      tx.update(haEntity).set({ name: "Humidity" }).where(eq(haEntity.registryId, sibling)).run();
      tx.insert(haEntityRename).values({
        id: newId(), registryId, oldEntityId, newEntityId: address, detectedAtMs: T0, source: "event",
      }).run();
    });
    const query = "Apple lampomi SENSOR.FORMER_PROBE";
    expect(search(query)).toMatchObject([{
      deviceId: "dev_lucas_iphone", matchedReading: `${address} · Previously ${oldEntityId}`, matchedReadingRegistryId: registryId,
    }]);
    expect(search("Apple humidity lampomi")).toEqual([]);
    expect(search(`Apple humidity ${oldEntityId}`)).toEqual([]);
    writeTx(handle.db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, registryId)).run());
    expect(search(query)).toEqual([]);
    expect(search(query, true)).toHaveLength(1);
    const user = seedUser(handle, { username: "reviewer", name: "Fixture reviewer" });
    writeTx(handle.db, tx => changeHaReview(tx, user.id, [{ kind: "entity", registryId }], true));
    expect(search(query, true)).toEqual([]);
    expect(search(query, true, true)).toHaveLength(1);

    // Sharing a device doesn't resolve an address used by two registry entries.
    writeTx(handle.db, tx => tx.insert(haEntityRename).values({
      id: newId(), registryId: sibling, oldEntityId, newEntityId: "sensor.lucas_iphone_battery_state",
      detectedAtMs: T0 + 1, source: "event",
    }).run());
    expect(search(query, true, true)).toEqual([]);
    expect(search(address, true, true)).toHaveLength(1);
  });

  it("counts a device dropped for having nothing live only once, as dead", () => {
    for (const entityId of [...registry.states.keys()]) makeRestored(registry, entityId);
    applySnapshot(handle, snapshotOf(registry), T0);

    const withDeadHidden = browseRegistry(handle.db, { includeHidden: false, query: "" });
    const withDeadShown = browseRegistry(handle.db, {
      includeHidden: false,
      query: "",
      hideDead: false,
    });

    expect(withDeadHidden.deadDeviceCount).toBeGreaterThan(0);
    // The number the disabled/hidden toggle reports must not move when the *other*
    // filter hides something: it is the same set of devices either way.
    expect(withDeadHidden.hiddenDeviceCount).toBe(withDeadShown.hiddenDeviceCount);
  });

  it("reports liveness as unmeasured after a registry-only sync", () => {
    applyRegistryList(handle, "device", registry.devices, T0);
    applyRegistryList(handle, "entity", registry.entities, T0);

    const result = browseRegistry(handle.db, { includeHidden: false, query: "" });

    // Nothing has been hidden, but nothing has been *checked* either — so "every device listed has
    // at least one live entity" is a claim about a measurement that has not happened (rule 8).
    expect(result.deadDeviceCount).toBe(0);
    expect(result.livenessUnmeasured).toBe(true);
  });

  it("stops reporting liveness as unmeasured once a snapshot has measured it", () => {
    applySnapshot(handle, snapshotOf(registry), T0);

    const result = browseRegistry(handle.db, { includeHidden: false, query: "" });
    expect(result.livenessUnmeasured).toBe(false);
  });

  it("reports an empty cache as unmeasured rather than as healthy", () => {
    const result = browseRegistry(handle.db, { includeHidden: false, query: "" });
    expect(result.cacheEmpty).toBe(true);
    expect(result.livenessUnmeasured).toBe(true);
  });

  it("shows a device whose only entities are diagnostic and offers those entities for linking", () => {
    applySnapshot(handle, snapshotOf(registry), T0);

    const result = browseRegistry(handle.db, { includeHidden: false, query: "Lucas iPhone" });
    const devices = result.groups.flatMap((floor) =>
      floor.areas.flatMap((area) => area.devices),
    );

    expect(devices.map((device) => device.deviceId)).toContain("dev_lucas_iphone");
    expect(
      readDeviceEntities(handle.db, "dev_lucas_iphone", { includeHidden: false }).map(
        (entity) => entity.registryId,
      ),
    ).toContain("reg_lucas_battery_level");
    expect(listLinkableEntities(handle.db).entities.map((entity) => entity.registryId)).toContain(
      "reg_lucas_battery_level",
    );
  });

  it("still excludes disabled diagnostic entities by default", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    writeTx(handle.db, (tx) => {
      tx.update(haEntity)
        .set({ disabledBy: "integration" })
        .where(eq(haEntity.registryId, "reg_lucas_battery_level"))
        .run();
    });

    expect(
      readDeviceEntities(handle.db, "dev_lucas_iphone", { includeHidden: false }).map(
        (entity) => entity.registryId,
      ),
    ).not.toContain("reg_lucas_battery_level");
    expect(
      readDeviceEntities(handle.db, "dev_lucas_iphone", { includeHidden: true }).map(
        (entity) => entity.registryId,
      ),
    ).toContain("reg_lucas_battery_level");
    expect(
      listLinkableEntities(handle.db).entities.map((entity) => entity.registryId),
    ).not.toContain("reg_lucas_battery_level");
  });

  it("excludes enabled entities of a disabled device by default", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    writeTx(handle.db, (tx) => {
      tx.update(haDevice)
        .set({ disabledBy: "user" })
        .where(eq(haDevice.deviceId, "dev_lucas_iphone"))
        .run();
    });

    expect(
      readDeviceEntities(handle.db, "dev_lucas_iphone", { includeHidden: false }),
    ).toEqual([]);
    expect(
      readDeviceEntities(handle.db, "dev_lucas_iphone", { includeHidden: true }).map(
        (entity) => entity.registryId,
      ),
    ).toContain("reg_lucas_battery_level");
    expect(
      listLinkableEntities(handle.db).entities.map((entity) => entity.registryId),
    ).not.toContain("reg_lucas_battery_level");
    expect(
      listLinkableEntities(handle.db, { includeHidden: true }).entities.map(
        (entity) => entity.registryId,
      ),
    ).toContain("reg_lucas_battery_level");
  });
});
