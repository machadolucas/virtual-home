/**
 * The registry cache against the sample household registry.
 *
 * The four behaviours that actually protect data: a rename must not break a link, a removal must
 * be visible rather than silent, the same registry id coming back must resurrect its row, and the
 * canonical battery entity must be the `%` one and not the `AAA` battery-type sensor.
 */
import { searchRecords } from "@/server/queries/search";
import { equipmentSearchNames } from "@/server/queries/assets/searchNames";
import { equipmentMatchReason } from "@/features/assets/searchNames";
import { readFileSync } from "node:fs";
import { asset, assetHaLink, auditLog, appAlert, haReview, location } from "@/db/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { eq } from "drizzle-orm";
import { writeTx, type DbHandle } from "@/db/client";
import { haEntityState } from "@/db/schema/ha";
import {
  applyRegistryList,
  applyRegistryLists,
  applySnapshot,
  normaliseName,
  suggestLocationMappings,
} from "@/server/ha/registryCache";
import { applyStates } from "@/server/ha/stateCache";
import { buildSampleRegistry, type FakeRegistry } from "../../helpers/fakeHa";
import { seedUser, testDb } from "../../helpers/db";
import {
  T0,
  linkDevice,
  linkEntity,
  one,
  rows,
  seedAsset,
  seedLocations,
  snapshotOf,
} from "./fixtures";

const DOOR_BATTERY = "reg_door_battery";
const DOOR_CONTACT = "reg_door_contact";

function fixtureEntity(id: string, address: string) {
  return { id, entity_id: address, unique_id: `${id}-unique`, platform: "fixture" };
}

function fixtureState(address: string, state: string) {
  const timestamp = new Date(T0).toISOString();
  return { entity_id: address, state, last_changed: timestamp, last_updated: timestamp, attributes: {} };
}

describe("registry cache", () => {
  let handle: DbHandle;
  let registry: FakeRegistry;

  beforeEach(() => {
    handle = testDb();
    registry = buildSampleRegistry();
  });

  afterEach(() => {
    handle.close();
  });

  it("persists a first snapshot with counts matching the registry", () => {
    const result = applySnapshot(handle, snapshotOf(registry), T0);

    expect(result.floorsSeen).toBe(registry.floors.length);
    expect(result.areasSeen).toBe(registry.areas.length);
    expect(result.devicesSeen).toBe(registry.devices.length);
    expect(result.entitiesSeen).toBe(registry.entities.length);
    expect(result.additionsDetected).toBe(
      registry.floors.length + registry.areas.length + registry.devices.length + registry.entities.length,
    );
    expect(result.removalsDetected).toBe(0);
    expect(result.renamesDetected).toBe(0);

    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_entity`)?.n).toBe(
      registry.entities.length,
    );
    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_device`)?.n).toBe(
      registry.devices.length,
    );

    const run = one<{ status: string; entities_seen: number; finished_at_ms: number }>(
      handle,
      `SELECT status, entities_seen, finished_at_ms FROM ha_sync_run`,
    );
    expect(run?.status).toBe("ok");
    expect(run?.entities_seen).toBe(registry.entities.length);
    expect(run?.finished_at_ms).toBe(T0);
  });

  it("keeps the registry graph intact: areas on floors, entities on devices", () => {
    applySnapshot(handle, snapshotOf(registry), T0);

    expect(
      one<{ floor_id: string }>(handle, `SELECT floor_id FROM ha_area WHERE area_id = 'kitchen'`)
        ?.floor_id,
    ).toBe("ground");
    expect(
      one<{ device_id: string }>(
        handle,
        `SELECT device_id FROM ha_entity WHERE registry_id = ?`,
        DOOR_CONTACT,
      )?.device_id,
    ).toBe("dev_door_sensor");
    // The Zigbee coordinator is a `service` device and the door sensor hangs off it.
    expect(
      one<{ via_device_id: string }>(
        handle,
        `SELECT via_device_id FROM ha_device WHERE device_id = 'dev_door_sensor'`,
      )?.via_device_id,
    ).toBe("dev_zigbee_coordinator");
    expect(
      one<{ entry_type: string }>(
        handle,
        `SELECT entry_type FROM ha_device WHERE device_id = 'dev_zigbee_coordinator'`,
      )?.entry_type,
    ).toBe("service");
  });

  it("is idempotent: a second identical snapshot changes nothing and detects nothing", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const again = applySnapshot(handle, snapshotOf(registry), T0 + 60_000);

    expect(again.additionsDetected).toBe(0);
    expect(again.removalsDetected).toBe(0);
    expect(again.renamesDetected).toBe(0);
    expect(again.canonicalBatteryChanges).toBe(0);
    expect(
      one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_entity WHERE removed_at_ms IS NOT NULL`)
        ?.n,
    ).toBe(0);
  });

  it("picks the % battery entity as canonical, never the type or voltage sensor", () => {
    applySnapshot(handle, snapshotOf(registry), T0);

    expect(
      one<{ canonical_battery_entity_id: string }>(
        handle,
        `SELECT canonical_battery_entity_id FROM ha_device WHERE device_id = 'dev_door_sensor'`,
      )?.canonical_battery_entity_id,
    ).toBe(DOOR_BATTERY);

    // The ventilation unit reports fan speeds in '%' but has no battery: it must stay unset.
    expect(
      one<{ canonical_battery_entity_id: string | null }>(
        handle,
        `SELECT canonical_battery_entity_id FROM ha_device WHERE device_id = 'dev_parmair'`,
      )?.canonical_battery_entity_id,
    ).toBeNull();

    const audits = rows<{ entity_id: string; changes_json: string }>(
      handle,
      `SELECT entity_id, changes_json FROM audit_log WHERE entity_table = 'ha_device'`,
    );
    expect(audits.map((row) => row.entity_id).sort()).toEqual([
      "dev_door_sensor",
      "dev_lucas_iphone",
      "dev_marja_iphone",
    ]);
    expect(JSON.parse(audits.find((row) => row.entity_id === "dev_door_sensor")!.changes_json)).toEqual(
      { canonical_battery_entity_id: [null, DOOR_BATTERY] },
    );
  });

  it("lets a manual battery_level link override the automatic pick", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    // Deliberately pin the voltage sensor: an override wins even against the exclusion rules.
    linkEntity(handle, {
      assetId,
      registryId: "reg_door_battery_voltage",
      entityIdSnapshot: "sensor.bedroom_door_sensor_battery_voltage",
      role: "battery_level",
    });

    const result = applySnapshot(handle, snapshotOf(registry), T0 + 1_000);

    expect(result.canonicalBatteryChanges).toBe(1);
    expect(
      one<{ canonical_battery_entity_id: string }>(
        handle,
        `SELECT canonical_battery_entity_id FROM ha_device WHERE device_id = 'dev_door_sensor'`,
      )?.canonical_battery_entity_id,
    ).toBe("reg_door_battery_voltage");
  });

  it("recovers proven imports once and follows device IDs even when titles swap", () => {
    const devices = [{ id: "east", name: "East" }, { id: "west", name: "West" }];
    applyRegistryList(handle, "device", devices, T0);
    for (const [id, name, deviceId] of [["one", "East", "east"], ["two", "West", "west"],
      ["manual", "East", "east"], ["edited", "West", "west"], ["repaired", "East", "east"]] as const) {
      seedAsset(handle, { id, name });
      const link = linkDevice(handle, { assetId: id, deviceId });
      if (id === "manual") continue;
      writeTx(handle.db, tx => {
        const base = { atMs: T0, actorKind: "user" as const, action: "created" };
        tx.insert(auditLog).values([
          { ...base, id: "l-" + id, entityTable: "asset_ha_link", entityId: link, summary: `linked device ${name} as primary` },
          { ...base, id: "a-" + id, entityTable: "asset", entityId: id, summary: `created from Home Assistant device ${name} with 1 link(s)` },
        ]).run();
        if (id === "edited") tx.insert(auditLog).values({ ...base, id: "edit", entityTable: "asset", entityId: id,
          action: "updated", summary: "edited", changesJson: JSON.stringify({ name: ["Custom", name] }) }).run();
        if (id === "repaired") tx.insert(auditLog).values({ ...base, id: "repair", entityTable: "asset_ha_link",
          entityId: link, action: "ha_link_repaired", summary: "repaired" }).run();
      });
    }
    const backfill = readFileSync("drizzle/0034_follow_imported_device_names.sql", "utf8").split("--> statement-breakpoint")[1]!;
    writeTx(handle.db, () => { handle.sqlite.prepare(backfill).run(); });
    const swapped = [{ id: "west", name: "East" }, { id: "east", name: "East", name_by_user: "West" }];
    applyRegistryList(handle, "device", swapped, T0 + 1);
    applyRegistryList(handle, "device", swapped, T0 + 2);
    expect(rows(handle, `SELECT a.id,a.name,l.ha_device_id idHa,l.imported_device_name tracked
      FROM asset a JOIN asset_ha_link l ON a.id=l.asset_id ORDER BY a.id`)).toEqual([
      { id: "edited", name: "West", idHa: "west", tracked: null },
      { id: "manual", name: "East", idHa: "east", tracked: null },
      { id: "one", name: "West", idHa: "east", tracked: "West" },
      { id: "repaired", name: "East", idHa: "east", tracked: null },
      { id: "two", name: "East", idHa: "west", tracked: "East" },
    ]);
    expect(rows(handle, "SELECT id FROM audit_log WHERE entity_table='asset' AND actor_kind='worker'")).toHaveLength(2);
    expect(rows(handle, "SELECT id FROM app_alert")).toEqual([]);
    applyRegistryList(handle, "device", [{ id: "east", name: "   " }, { id: "west", name: "New", disabled_by: "user" }], T0 + 3);
    expect(rows(handle, "SELECT id FROM audit_log WHERE entity_table='asset' AND actor_kind='worker'")).toHaveLength(2);
    applyRegistryList(handle, "device", [{ id: "east", name: "Window" }, { id: "west", name: "East" }], T0 + 4);
    expect(one(handle, "SELECT name FROM asset WHERE id='one'")).toEqual({ name: "Window" });
    const results = searchRecords(handle.db, "east", { kind: "equipment" })[0]!.hits;
    expect(results[0]!.label).toBe("East");
    expect(results.find(hit => hit.id === "one")).toMatchObject({
      label: "Window", secondary: expect.stringContaining("Previously “East”"), href: "/equipment/one",
    });
    const names = equipmentSearchNames(handle.db, true).get("one");
    expect(names?.previous).toEqual(["West", "East"]);
    expect(equipmentMatchReason(names, ["east"])).toEqual({ label: "Previously “East”", connections: false });
  });

  it("finds linked equipment by a prior address but never points a reused address at the old unit", () => {
    const old = "sensor.previous_office";
    const current = "sensor.current_office";
    const original = fixtureEntity("first", old);
    applyRegistryList(handle, "entity", [original], T0);
    const id = seedAsset(handle, { name: "Air monitor" });
    linkEntity(handle, { assetId: id, registryId: "first", entityIdSnapshot: old });
    original.entity_id = current;
    applyRegistryList(handle, "entity", [original], T0 + 1);
    const search = (query: string) => searchRecords(handle.db, query, { kind: "equipment" })[0]?.hits ?? [];
    expect(search(old.toUpperCase())).toEqual([expect.objectContaining({
      label: "Air monitor", secondary: expect.stringContaining("Previous Home Assistant ID · " + old),
    })]);
    expect(search("previous_office")).toEqual([]);
    expect(search(current)[0]?.id).toBe(id);
    const next = fixtureEntity("other", old);
    applyRegistryList(handle, "entity", [original, next], T0 + 2);
    expect(search(old)).toEqual([]);
    applyRegistryList(handle, "entity", [original], T0 + 2);
    expect(search(old)).toEqual([]); // The other owner was removed without a rename.
    applyRegistryList(handle, "entity", [original, next], T0 + 2);
    const nextId = seedAsset(handle, { name: "New monitor" });
    linkEntity(handle, { assetId: nextId, registryId: "other", entityIdSnapshot: old });
    expect(search(old).map(hit => hit.id)).toEqual([nextId]);
    next.entity_id = "sensor.other_office";
    applyRegistryList(handle, "entity", [original, next], T0 + 3);
    expect(search(old)).toEqual([]);
    applyRegistryList(handle, "entity", [next], T0 + 4);
    expect(search(current)).toEqual([]);
    expect(rows(handle, "SELECT id FROM app_alert WHERE kind='ha_entity_renamed'")).toEqual([]);
  });

  it("opens Connections for exact device readings, once per unit, preferring explicit links", () => {
    const address = "binary_sensor.shared_motion";
    applyRegistryList(handle, "device", [{ id: "shared" }], T0);
    applyRegistryList(handle, "entity", [{ ...fixtureEntity("motion", address), device_id: "shared" }], T0);
    const first = seedAsset(handle, { name: "First" });
    const second = seedAsset(handle, { name: "Second" });
    linkDevice(handle, { assetId: first, deviceId: "shared" });
    linkDevice(handle, { assetId: second, deviceId: "shared" });
    linkEntity(handle, { assetId: second, registryId: "motion", entityIdSnapshot: address, role: "status" });

    expect(equipmentSearchNames(handle.db, false).size).toBe(0);
    const names = equipmentSearchNames(handle.db, true);
    expect(names.get(first)).toMatchObject({ addresses: [], deviceReadings: [address] });
    expect(names.get(second)).toMatchObject({ addresses: [address], deviceReadings: [] });
    expect(equipmentMatchReason(names.get(first), [address])).toEqual({
      label: "Device reading · " + address, connections: true,
    });
    const results = searchRecords(handle.db, address.toUpperCase(), { kind: "equipment" })[0]!.hits;
    expect(results).toMatchObject([
      { id: first, href: `/equipment/${first}?tab=connections`, secondary: expect.stringContaining("Device reading · " + address) },
      { id: second, href: `/equipment/${second}?tab=connections`, secondary: expect.stringContaining("Home Assistant · " + address) },
    ]);
    expect(searchRecords(handle.db, "binary_sensor.shared", { kind: "equipment" })).toEqual([]);
    expect(searchRecords(handle.db, address + " First", { kind: "equipment" })).toEqual([]);
  });

  it("follows a renamed reading to its current device but drops ambiguous and retired addresses", () => {
    const old = "sensor.shared_address";
    const current = "sensor.renamed_reading";
    const reading = { ...fixtureEntity("reading", old), device_id: "one" };
    applyRegistryList(handle, "device", [{ id: "one" }, { id: "two" }], T0);
    applyRegistryList(handle, "entity", [reading], T0);
    const first = seedAsset(handle, { name: "First" });
    const second = seedAsset(handle, { name: "Second" });
    linkDevice(handle, { assetId: first, deviceId: "one" });
    linkDevice(handle, { assetId: second, deviceId: "two" });
    const hits = (query: string) => searchRecords(handle.db, query, { kind: "equipment" })[0]?.hits ?? [];
    reading.entity_id = current;
    applyRegistryList(handle, "entity", [reading], T0 + 1);
    expect(hits(old)).toMatchObject([{ id: first, href: `/equipment/${first}?tab=connections`,
      secondary: expect.stringContaining("Previous device reading · " + old) }]);
    reading.device_id = "two";
    applyRegistryList(handle, "entity", [reading], T0 + 2);
    expect(hits(current).map(hit => hit.id)).toEqual([second]);
    expect(hits(old).map(hit => hit.id)).toEqual([second]);
    const other = { ...fixtureEntity("other", old), device_id: "one" };
    applyRegistryList(handle, "entity", [reading, other], T0 + 3);
    expect(hits(old).map(hit => hit.id)).toEqual([first]);
    applyRegistryList(handle, "entity", [reading], T0 + 4);
    expect(hits(old)).toEqual([]);
    applyRegistryList(handle, "entity", [reading, other], T0 + 5);
    other.entity_id = "sensor.different_address";
    applyRegistryList(handle, "entity", [reading, other], T0 + 6);
    expect(hits(old)).toEqual([]);
    applyRegistryList(handle, "entity", [other], T0 + 7);
    expect(hits(current)).toEqual([]);
  });

  it("indexes only supported visible readings of enabled devices with active links", () => {
    const reading = (id: string, domain = "sensor") => ({ ...fixtureEntity(id, domain + "." + id), device_id: "device" });
    applyRegistryList(handle, "device", [{ id: "device" }], T0);
    applyRegistryList(handle, "entity", [
      { ...reading("visible"), entity_category: "diagnostic" },
      { ...reading("hidden"), hidden_by: "user" }, { ...reading("disabled"), disabled_by: "user" },
      { ...reading("setting"), entity_category: "config" }, reading("ignored"), reading("command", "button"),
      reading("control", "switch"),
    ], T0);
    const owner = seedUser(handle, { username: "reviewer", name: "Fixture reviewer" });
    const assetId = seedAsset(handle, { name: "Monitor" });
    const link = linkDevice(handle, { assetId, deviceId: "device" });
    writeTx(handle.db, tx => tx.insert(haReview).values({
      kind: "entity", registryId: "ignored", ignored: true, updatedBy: owner.id, updatedAtMs: T0,
    }).run());
    const readings = () => equipmentSearchNames(handle.db, true).get(assetId)?.deviceReadings ?? [];
    expect(readings()).toEqual(["sensor.visible"]);
    applyRegistryList(handle, "device", [{ id: "device", disabled_by: "user" }], T0 + 1);
    expect(readings()).toEqual([]);
    applyRegistryList(handle, "device", [{ id: "device" }], T0 + 2);
    expect(readings()).toEqual(["sensor.visible"]);
    writeTx(handle.db, tx => tx.update(assetHaLink).set({ linkState: "retired" }).where(eq(assetHaLink.id, link)).run());
    expect(readings()).toEqual([]);
  });

  it("resolves only historic informational notices covered by registry history", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    registry.entities.find(entry => entry.id === DOOR_CONTACT)!.entity_id = "binary_sensor.new_contact";
    writeTx(handle.db, tx => {
      for (const [id, registryId, severity] of [["old", DOOR_CONTACT, "info"], ["warning", DOOR_CONTACT, "warning"],
        ["unproven", DOOR_BATTERY, "info"]] as const) {
        tx.insert(appAlert).values({ id, title: id, severity, kind: "ha_entity_renamed", entityTable: "ha_entity", entityId: registryId,
          dedupeKey: `ha_entity_renamed:${registryId}:${id}`, firstSeenAtMs: T0, lastSeenAtMs: T0 }).run();
      }
    });
    applySnapshot(handle, snapshotOf(registry), T0 + 1);
    expect(rows(handle, "SELECT id FROM app_alert WHERE resolved_at_ms IS NOT NULL")).toEqual([{ id: "old" }]);
    expect(rows(handle, "SELECT id FROM ha_entity_rename")).toHaveLength(1);
  });

  it("records a rename in history and keeps the link active without raising an alert", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    const linkId = linkEntity(handle, {
      assetId,
      registryId: DOOR_CONTACT,
      entityIdSnapshot: "binary_sensor.bedroom_door_sensor_contact",
    });

    registry.entities.find((entry) => entry.id === DOOR_CONTACT)!.entity_id =
      "binary_sensor.bedroom_door_contact";
    const result = applySnapshot(handle, snapshotOf(registry), T0 + 5_000);

    expect(result.renamesDetected).toBe(1);
    expect(result.removalsDetected).toBe(0);
    expect(result.additionsDetected).toBe(0);

    const rename = one<{ old_entity_id: string; new_entity_id: string; source: string }>(
      handle,
      `SELECT old_entity_id, new_entity_id, source FROM ha_entity_rename WHERE registry_id = ?`,
      DOOR_CONTACT,
    );
    expect(rename).toEqual({
      old_entity_id: "binary_sensor.bedroom_door_sensor_contact",
      new_entity_id: "binary_sensor.bedroom_door_contact",
      source: "registry_sync",
    });

    const link = one<{ link_state: string; entity_id_snapshot: string }>(
      handle,
      `SELECT link_state, entity_id_snapshot FROM asset_ha_link WHERE id = ?`,
      linkId,
    );
    // Nothing breaks: the FK is the registry id. Only the informational snapshot moves.
    expect(link).toEqual({
      link_state: "active",
      entity_id_snapshot: "binary_sensor.bedroom_door_contact",
    });

    const alert = one<{ kind: string; severity: string }>(
      handle,
      `SELECT kind, severity FROM app_alert WHERE kind = 'ha_entity_renamed'`,
    );
    expect(alert).toBeUndefined();
  });

  it("flags links missing and warns when an entity disappears", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    const linkId = linkEntity(handle, {
      assetId,
      registryId: DOOR_CONTACT,
      entityIdSnapshot: "binary_sensor.bedroom_door_sensor_contact",
    });

    registry.entities = registry.entities.filter((entry) => entry.id !== DOOR_CONTACT);
    const result = applySnapshot(handle, snapshotOf(registry), T0 + 5_000);

    expect(result.removalsDetected).toBe(1);
    expect(result.linksMarkedMissing).toBe(1);

    // Soft delete, never a hard delete: the link still points at this row.
    expect(
      one<{ removed_at_ms: number }>(
        handle,
        `SELECT removed_at_ms FROM ha_entity WHERE registry_id = ?`,
        DOOR_CONTACT,
      )?.removed_at_ms,
    ).toBe(T0 + 5_000);

    expect(
      one<{ link_state: string }>(handle, `SELECT link_state FROM asset_ha_link WHERE id = ?`, linkId)
        ?.link_state,
    ).toBe("missing");

    const alert = one<{ kind: string; severity: string; title: string }>(
      handle,
      `SELECT kind, severity, title FROM app_alert WHERE kind = 'ha_link_missing'`,
    );
    expect(alert?.severity).toBe("warning");
    expect(alert?.title).toContain("Bedroom door sensor");
  });

  it.each([false, true])("atomically swaps two live addresses and independently removes another entity (reversed: %s)", (reverse) => {
    const first = fixtureEntity("fixture-a", "sensor.first");
    const second = fixtureEntity("fixture-b", "sensor.second");
    const retired = fixtureEntity("fixture-retired", "sensor.retired");
    const unchanged = fixtureEntity("fixture-unchanged", "sensor.unchanged");
    applyRegistryList(handle, "entity", [first, second, retired, unchanged], T0);
    for (const entity of [first, second, retired]) {
      linkEntity(handle, {
        assetId: seedAsset(handle, { name: entity.id }),
        registryId: entity.id,
        entityIdSnapshot: entity.entity_id,
      });
    }
    applyStates(handle, [fixtureState(first.entity_id, "31"), fixtureState(second.entity_id, "74"),
      fixtureState(retired.entity_id, "51"), fixtureState(unchanged.entity_id, "89")], T0, { onlyInteresting: false });

    const next = [{ ...first, entity_id: second.entity_id }, { ...second, entity_id: first.entity_id }, unchanged];
    const sync = applyRegistryList(handle, "entity", reverse ? next.reverse() : next, T0 + 1_000);

    expect(sync).toMatchObject({ renamesDetected: 2, removalsDetected: 1, resurrectionsDetected: 0, linksMarkedMissing: 1 });
    expect(rows(handle, `SELECT registry_id, entity_id, state, observed_at_ms FROM ha_entity_state ORDER BY registry_id`)).toEqual([
      { registry_id: first.id, entity_id: second.entity_id, state: "31", observed_at_ms: T0 },
      { registry_id: second.id, entity_id: first.entity_id, state: "74", observed_at_ms: T0 },
      { registry_id: unchanged.id, entity_id: unchanged.entity_id, state: "89", observed_at_ms: T0 },
    ]);
    expect(rows(handle, `SELECT ha_entity_registry_id, entity_id_snapshot, link_state FROM asset_ha_link ORDER BY ha_entity_registry_id`)).toEqual([
      { ha_entity_registry_id: first.id, entity_id_snapshot: second.entity_id, link_state: "active" },
      { ha_entity_registry_id: second.id, entity_id_snapshot: first.entity_id, link_state: "active" },
      { ha_entity_registry_id: retired.id, entity_id_snapshot: retired.entity_id, link_state: "missing" },
    ]);
    expect(rows(handle, `SELECT registry_id, old_entity_id, new_entity_id FROM ha_entity_rename ORDER BY registry_id`)).toEqual([
      { registry_id: first.id, old_entity_id: first.entity_id, new_entity_id: second.entity_id },
      { registry_id: second.id, old_entity_id: second.entity_id, new_entity_id: first.entity_id },
    ]);
    expect(one(handle, `SELECT removed_at_ms FROM ha_entity WHERE registry_id = ?`, retired.id)).toEqual({ removed_at_ms: T0 + 1_000 });
    expect(one(handle, `SELECT first_seen_ms FROM ha_entity WHERE registry_id = ?`, first.id)).toEqual({ first_seen_ms: T0 });
  });

  it("moves only proven readings through a rename chain when an insertion reuses the first old address", () => {
    const first = fixtureEntity("fixture-a", "sensor.first");
    const second = fixtureEntity("fixture-b", "sensor.second");
    const reused = fixtureEntity("fixture-new", first.entity_id);
    const end = "sensor.end";
    applyRegistryList(handle, "entity", [first, second], T0);
    applyStates(handle, [fixtureState(first.entity_id, "31"), fixtureState(second.entity_id, "74"),
      fixtureState(end, "95")], T0, { onlyInteresting: false });
    writeTx(handle.db, (tx) => {
      tx.update(haEntityState).set({ registryId: null }).where(eq(haEntityState.entityId, second.entity_id)).run();
    });

    const result = applyRegistryList(handle, "entity", [
      reused, { ...second, entity_id: end }, { ...first, entity_id: second.entity_id },
    ], T0 + 1_000);

    expect(result).toMatchObject({ additionsDetected: 1, renamesDetected: 2, removalsDetected: 0 });
    expect(rows(handle, `SELECT registry_id, entity_id, state FROM ha_entity_state`)).toEqual([
      { registry_id: first.id, entity_id: second.entity_id, state: "31" },
    ]);
    expect(one(handle, `SELECT registry_id FROM ha_entity WHERE entity_id = ? AND removed_at_ms IS NULL`, first.entity_id)).toEqual({ registry_id: reused.id });
  });

  it("re-raising a removal bumps seen_count instead of adding rows", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    linkEntity(handle, {
      assetId,
      registryId: DOOR_CONTACT,
      entityIdSnapshot: "binary_sensor.bedroom_door_sensor_contact",
    });
    registry.entities = registry.entities.filter((entry) => entry.id !== DOOR_CONTACT);

    applySnapshot(handle, snapshotOf(registry), T0 + 5_000);
    // A link already `missing` is not re-flagged, so the alert stays at one row and one sighting.
    applySnapshot(handle, snapshotOf(registry), T0 + 10_000);

    const alerts = rows<{ seen_count: number }>(
      handle,
      `SELECT seen_count FROM app_alert WHERE kind = 'ha_link_missing'`,
    );
    expect(alerts).toHaveLength(1);
  });

  it("resurrects the row and reactivates the link when the same registry id comes back", () => {
    const full = buildSampleRegistry();
    applySnapshot(handle, snapshotOf(registry), T0);
    const assetId = seedAsset(handle, { name: "Bedroom door sensor" });
    const linkId = linkEntity(handle, {
      assetId,
      registryId: DOOR_CONTACT,
      entityIdSnapshot: "binary_sensor.bedroom_door_sensor_contact",
    });

    registry.entities = registry.entities.filter((entry) => entry.id !== DOOR_CONTACT);
    applySnapshot(handle, snapshotOf(registry), T0 + 5_000);

    registry.entities = full.entities;
    const result = applySnapshot(handle, snapshotOf(registry), T0 + 10_000);

    expect(result.resurrectionsDetected).toBe(1);
    expect(
      one<{ removed_at_ms: number | null }>(
        handle,
        `SELECT removed_at_ms FROM ha_entity WHERE registry_id = ?`,
        DOOR_CONTACT,
      )?.removed_at_ms,
    ).toBeNull();
    expect(
      one<{ link_state: string }>(handle, `SELECT link_state FROM asset_ha_link WHERE id = ?`, linkId)
        ?.link_state,
    ).toBe("active");
    expect(
      one<{ resolved_at_ms: number | null }>(
        handle,
        `SELECT resolved_at_ms FROM app_alert WHERE kind = 'ha_link_missing'`,
      )?.resolved_at_ms,
    ).toBe(T0 + 10_000);
  });

  it("restores returning device and entity links only on current equipment, even after legacy retirements", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const successor = seedAsset(handle, { name: "Successor" });
    const owners = (["removed", "retired", "lost", "superseded", "planned", "installed"] as const).map(status => {
      const assetId = seedAsset(handle, { name: status });
      const device = linkDevice(handle, { assetId, deviceId: "dev_door_sensor" });
      const entity = linkEntity(handle, { assetId, registryId: DOOR_CONTACT,
        entityIdSnapshot: "binary_sensor.bedroom_door_sensor_contact", role: "status" });
      return { status, assetId, device, entity };
    });
    // Both links disappeared while in service. Older versions could leave them
    // missing after a retirement, even when the owner had been superseded.
    applyRegistryList(handle, "entity", registry.entities.filter(row => row.id !== DOOR_CONTACT), T0 + 1);
    applyRegistryList(handle, "device", registry.devices.filter(row => row.id !== "dev_door_sensor"), T0 + 2);
    writeTx(handle.db, tx => {
      for (const { status, assetId } of owners) {
        tx.update(asset).set(status === "superseded" ? { replacedByAssetId: successor } : { status })
          .where(eq(asset.id, assetId)).run();
      }
    });
    applyRegistryList(handle, "device", registry.devices, T0 + 3);
    applyRegistryList(handle, "entity", registry.entities, T0 + 4);
    for (const { status, device, entity } of owners) {
      const live = status === "installed" || status === "planned";
      for (const id of [device, entity]) {
        expect(one(handle, "SELECT link_state FROM asset_ha_link WHERE id=?", id))
          .toEqual({ link_state: live ? "active" : "missing" });
        expect(one(handle, "SELECT resolved_at_ms FROM app_alert WHERE entity_id=?", id))
          .toEqual({ resolved_at_ms: id === device ? T0 + 3 : T0 + 4 });
      }
    }
  });

  it("restores a returning registry identity at its new address and keeps a reused address separate", () => {
    const original = fixtureEntity("fixture-stable-id", "sensor.fixture_old_address");
    const returned = { ...original, entity_id: "sensor.fixture_new_address", unique_id: "new-integration-identifier", platform: "integration-v2" };
    const occupant = fixtureEntity("different-entry", original.entity_id);
    applyRegistryList(handle, "entity", [original], T0);
    const assetId = seedAsset(handle, { name: "Fixture meter" });
    const linkId = linkEntity(handle, { assetId, registryId: original.id, entityIdSnapshot: original.entity_id });
    applyRegistryList(handle, "entity", [occupant], T0 + 1);
    applyRegistryList(handle, "entity", [occupant, returned], T0 + 2);
    expect(one(handle, `SELECT l.link_state,l.entity_id_snapshot,l.unique_id_snapshot,l.platform_snapshot,e.entity_id
      FROM asset_ha_link l JOIN ha_entity e ON e.registry_id=l.ha_entity_registry_id WHERE l.id=?`, linkId)).toEqual({ link_state: "active",
      entity_id_snapshot: returned.entity_id, unique_id_snapshot: returned.unique_id, platform_snapshot: returned.platform, entity_id: returned.entity_id });
    expect(one(handle, `SELECT resolved_at_ms FROM app_alert WHERE entity_id=?`, linkId)).toEqual({ resolved_at_ms: T0 + 2 });
    applyRegistryList(handle, "entity", [occupant], T0 + 3);
    expect(one(handle, `SELECT link_state,entity_id_snapshot FROM asset_ha_link WHERE id=?`, linkId)).toEqual({ link_state: "missing", entity_id_snapshot: returned.entity_id });
  });

  it("leaves a returning address-only identity for review and reconciles stale warnings without dismissing a real missing link", () => {
    const entry = { entity_id: "sensor.address_only" };
    applyRegistryList(handle, "entity", [entry], T0);
    const assetId = seedAsset(handle, { name: "Fixture panel" });
    const linkId = linkEntity(handle, { assetId, registryId: entry.entity_id, entityIdSnapshot: entry.entity_id });
    applyRegistryList(handle, "entity", [], T0 + 1);
    applyRegistryList(handle, "entity", [entry], T0 + 2);
    expect(one(handle, `SELECT link_state FROM asset_ha_link WHERE id=?`, linkId)).toEqual({ link_state: "missing" });
    expect(one(handle, `SELECT resolved_at_ms FROM app_alert WHERE entity_id=?`, linkId)).toEqual({ resolved_at_ms: null });
    writeTx(handle.db, () => { handle.sqlite.prepare('DELETE FROM asset_ha_link WHERE id=?').run(linkId); });
    applyRegistryLists(handle, { entities: [entry],devices: [],areas: [],floors: [] }, T0 + 3);
    expect(one(handle, `SELECT resolved_at_ms FROM app_alert WHERE entity_id=?`, linkId)).toEqual({ resolved_at_ms: T0 + 3 });
  });

  it("flags device links missing when the device disappears", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    const assetId = seedAsset(handle, { name: "House ventilation" });
    const linkId = linkDevice(handle, { assetId, deviceId: "dev_parmair_filter" });

    registry.devices = registry.devices.filter((entry) => entry.id !== "dev_parmair_filter");
    registry.entities = registry.entities.filter((entry) => entry.id !== "reg_hrv_filter_days");
    applySnapshot(handle, snapshotOf(registry), T0 + 5_000);

    expect(
      one<{ link_state: string }>(handle, `SELECT link_state FROM asset_ha_link WHERE id = ?`, linkId)
        ?.link_state,
    ).toBe("missing");
  });

  it("applyRegistryList refreshes a single registry and writes its own sync run", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    // The state cache is what battery selection reads on a registry-only refresh.
    applyStates(handle, [...registry.states.values()], T0, { onlyInteresting: true });

    registry.entities.find((entry) => entry.id === DOOR_BATTERY)!.entity_id =
      "sensor.bedroom_door_battery";
    const result = applyRegistryList(handle, "entity", registry.entities, T0 + 1_000);

    expect(result.renamesDetected).toBe(1);
    expect(result.entitiesSeen).toBe(registry.entities.length);
    expect(
      one<{ entity_id: string }>(
        handle,
        `SELECT entity_id FROM ha_entity WHERE registry_id = ?`,
        DOOR_BATTERY,
      )?.entity_id,
    ).toBe("sensor.bedroom_door_battery");
    // Selection survives the rename because it is keyed on the registry id.
    expect(
      one<{ canonical_battery_entity_id: string }>(
        handle,
        `SELECT canonical_battery_entity_id FROM ha_device WHERE device_id = 'dev_door_sensor'`,
      )?.canonical_battery_entity_id,
    ).toBe(DOOR_BATTERY);
    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)?.n).toBe(2);
  });

  it("applyRegistryLists applies all four registries in one run row", () => {
    applySnapshot(handle, snapshotOf(registry), T0);
    applyStates(handle, [...registry.states.values()], T0, { onlyInteresting: true });

    const result = applyRegistryLists(
      handle,
      {
        entities: registry.entities,
        devices: registry.devices,
        areas: registry.areas,
        floors: registry.floors,
      },
      T0 + 3_600_000,
    );

    expect(result.additionsDetected).toBe(0);
    expect(result.canonicalBatteryChanges).toBe(0);
    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM ha_sync_run`)?.n).toBe(2);
  });
});

describe("location mapping suggestions", () => {
  let handle: DbHandle;
  let registry: FakeRegistry;

  beforeEach(() => {
    handle = testDb();
    registry = buildSampleRegistry();
    applySnapshot(handle, snapshotOf(registry), T0);
  });

  afterEach(() => {
    handle.close();
  });

  it("normalises names for matching", () => {
    expect(normaliseName("Technical Room")).toBe("technical room");
    expect(normaliseName("basement-technical-room")).toBe("basement technical room");
    expect(normaliseName("Kylmä­varasto")).toBe("kylma varasto");
  });

  it("suggests exact normalised name matches and never confirms them", () => {
    const locations = seedLocations(handle);
    const suggestions = suggestLocationMappings(handle, T0 + 1_000);

    expect(
      suggestions.map((suggestion) => [suggestion.haKind, suggestion.haId, suggestion.locationId]),
    ).toEqual(
      expect.arrayContaining([
        ["area", "kitchen", locations.kitchen],
        ["area", "technical_room", locations.technicalRoom],
        ["floor", "basement", locations.basement],
        ["floor", "ground", locations.ground],
      ]),
    );

    const stored = rows<{ ha_kind: string; ha_id: string; source: string; confidence: number }>(
      handle,
      `SELECT ha_kind, ha_id, source, confidence FROM location_mapping ORDER BY ha_kind, ha_id`,
    );
    expect(stored.every((row) => row.source === "suggested")).toBe(true);
    expect(stored.every((row) => row.confidence === 1)).toBe(true);
    // 'Bedroom' and 'First floor' have no location with that name.
    expect(stored.map((row) => row.ha_id)).toEqual([
      "kitchen",
      "technical_room",
      "basement",
      "ground",
    ]);
  });

  it("does not offer a property or building as a room match", () => {
    const places = seedLocations(handle);
    writeTx(handle.db, tx => {
      tx.update(location).set({ name: "Kitchen" }).where(eq(location.id, places.property)).run();
      tx.update(location).set({ name: "Bedroom" }).where(eq(location.id, places.building)).run();
    });
    const suggestions = suggestLocationMappings(handle, T0 + 1_000);
    expect(suggestions.some(row => row.haId === "kitchen")).toBe(true);
    expect(suggestions.some(row => row.haId === "bedroom")).toBe(false);
  });

  it("leaves an existing decision alone, including a rejection", () => {
    const locations = seedLocations(handle);
    handle.sqlite
      .prepare(
        `INSERT INTO location_mapping
           (id, ha_kind, ha_id, location_id, source, match_reason, created_at_ms, updated_at_ms)
         VALUES ('m1', 'area', 'kitchen', ?, 'rejected', 'manual', ?, ?)`,
      )
      .run(locations.technicalRoom, T0, T0);

    const suggestions = suggestLocationMappings(handle, T0 + 1_000);
    expect(suggestions.some((suggestion) => suggestion.haId === "kitchen")).toBe(false);
    expect(
      one<{ source: string }>(
        handle,
        `SELECT source FROM location_mapping WHERE ha_kind = 'area' AND ha_id = 'kitchen'`,
      )?.source,
    ).toBe("rejected");
  });

  it("does not guess when two locations share a name", () => {
    handle.sqlite
      .prepare(
        `INSERT INTO location_mapping (id, ha_kind, ha_id, location_id, source, created_at_ms, updated_at_ms)
         SELECT 'noop', 'area', '__none__', id, 'suggested', ?, ? FROM location LIMIT 0`,
      )
      .run(T0, T0);

    const propertyId = "loc-property";
    handle.sqlite
      .prepare(
        `INSERT INTO location (id, kind, parent_id, name, slug, sort_order, is_outdoor,
                               needs_reconciliation, created_at_ms, updated_at_ms)
         VALUES (?, 'property', NULL, 'Home', 'home', 0, 0, 0, ?, ?)`,
      )
      .run(propertyId, T0, T0);
    for (const [index, id] of ["loc-kitchen-a", "loc-kitchen-b"].entries()) {
      handle.sqlite
        .prepare(
          `INSERT INTO location (id, kind, parent_id, name, slug, sort_order, is_outdoor,
                                 needs_reconciliation, created_at_ms, updated_at_ms)
           VALUES (?, 'room', ?, 'Kitchen', ?, 0, 0, 0, ?, ?)`,
        )
        .run(id, propertyId, `kitchen-${index}`, T0, T0);
    }

    const suggestions = suggestLocationMappings(handle, T0 + 1_000);
    expect(suggestions.some((suggestion) => suggestion.haId === "kitchen")).toBe(false);
  });

  it("does nothing when there are no locations yet", () => {
    expect(suggestLocationMappings(handle, T0 + 1_000)).toEqual([]);
    expect(one<{ n: number }>(handle, `SELECT count(*) AS n FROM location_mapping`)?.n).toBe(0);
  });
});
