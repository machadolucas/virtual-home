import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { asset, assetPlacement, householdSetting, location, modelNode, system, systemAsset, systemLocation } from "@/db/schema";
import { equipmentLocationScope, installedMapMatches, locationRecordLinks, mappedHouseLocations } from "@/server/queries/houseLocations";
import { listPlanTargets, resolveTargets } from "@/server/queries/maintenance/targets";
import { listSystems, systemEquipmentOptions } from "@/server/queries/assets/systems";
import { searchRecords } from "@/server/queries/search";
import { seedAsset, seedRevision, setupHarness, teardownHarness, type Harness } from "./harness";

vi.mock("server-only", () => ({}));
let h: Harness;

beforeEach(async () => {
  h = await setupHarness();
  const other = seedRevision(h.handle, "different-model");
  const places = [
    { id: "home", name: "Fixture property", kind: "property" },
    { id: "house", name: "Fixture house", kind: "building", parentId: "home", modelNodeId: "b-test" },
    { id: "lower", name: "Lower level", kind: "floor", parentId: "house", modelNodeId: "f-test" },
    { id: "studio", name: "Studio", kind: "room", parentId: "lower", modelNodeId: "r-test" },
    { id: "garage", name: "Garage", kind: "building", parentId: "home" },
    { id: "garage-floor", name: "Lower level", kind: "floor", parentId: "garage" },
    { id: "yard", name: "Lawn", kind: "zone", parentId: "home", modelNodeId: "e-test" },
    { id: "former", name: "Former studio", kind: "room", parentId: "lower", modelRevisionId: other, modelNodeId: "r-test" },
    { id: "flagged", name: "Unconfirmed room", kind: "room", parentId: "lower", modelNodeId: "r-flagged", needsReconciliation: true },
    { id: "wrong", name: "Mismatched room", kind: "room", parentId: "lower", modelNodeId: "f-wrong" },
  ] satisfies (Partial<typeof location.$inferInsert> & { id: string; name: string })[];
  writeTx(h.handle.db, tx => {
    const pointer = { currentModelId: h.modelId, currentModelRevisionId: h.revisionId };
    tx.insert(householdSetting).values({ id: "household", displayName: "Test", ...pointer, createdAtMs: 1, updatedAtMs: 1 })
      .onConflictDoUpdate({ target: householdSetting.id, set: pointer }).run();
    for (const [nodeId, kind] of [["b-test","building"],["f-test","floor"],["r-test","room"],["e-test","element"],["r-flagged","room"],["f-wrong","floor"]] as const) {
      tx.insert(modelNode).values({ id: nodeId, revisionId: h.revisionId, nodeId, kind, name: nodeId }).run();
    }
    tx.insert(modelNode).values({ id: "other-room", revisionId: other, nodeId: "r-test", kind: "room", name: "Other studio" }).run();
    for (const place of places) tx.insert(location).values({ modelRevisionId: h.revisionId, slug: place.id, createdAtMs: 1, updatedAtMs: 1, ...place }).run();
  });
});
afterEach(() => teardownHarness(h));

it("offers the same verified place in the work picker and task without assigning a room", () => {
  const db = h.handle.db;
  const id = seedAsset(h.handle, "Gauge");
  writeTx(db, tx => tx.insert(assetPlacement).values({
    id: "gauge-body", assetId: id, modelRevisionId: h.revisionId, modelNodeId: "r-test",
    posX: 1, posY: 1, posZ: 1, createdAtMs: 1, updatedAtMs: 1,
  }).run());
  const key = `asset:${id}`;
  const hints = () => [
    listPlanTargets(db).find(option => option.value === key)?.hint,
    resolveTargets(db, [{ assetId: id, locationId: null, systemId: null }]).get(key)?.context,
  ];
  const room = "Room from House · Studio · Lower level · Fixture house";
  expect(hints()).toEqual([room, room]);
  writeTx(db, tx => tx.update(asset).set({ locationId: "garage" }).where(eq(asset.id, id)).run());
  expect(hints()).toEqual(["Garage", "Garage"]);
  writeTx(db, tx => {
    tx.update(asset).set({ locationId: null }).where(eq(asset.id, id)).run();
    tx.update(assetPlacement).set({ needsReconciliation: true }).where(eq(assetPlacement.id, "gauge-body")).run();
  });
  expect(hints()).toEqual(["", null]);
});

it("opens the addressable kind and exact semantic ID from search, linked records and maintenance", () => {
  const { db } = h.handle;
  for (const [id, name, selection] of [
    ["house", "Fixture house", "building:b-test"], ["lower", "Lower level", "floor:f-test"],
    ["studio", "Studio", "room:r-test"], ["yard", "Lawn", "element:e-test"],
  ] as const) {
    const href = `/house?sel=${selection}`;
    expect(locationRecordLinks(db, [id]).get(id)).toEqual({ label: name, href });
    expect(searchRecords(db, name, { kind: "rooms" })[0]?.hits.find(hit => hit.id === id))
      .toMatchObject({ href, alternate: { text: "Equipment", href: `/equipment?location=${id}` } });
    expect(resolveTargets(db, [{ assetId: null, systemId: null, locationId: id }]).get(`location:${id}`))
      .toMatchObject({ name, locatable: true, locateHref: href });
  }
});

it("keeps the House and equipment destinations together when paging places with the same name", () => {
  const { db, sqlite } = h.handle;
  const id = "studio/2 & loft";
  const stamps = { createdAtMs: 1, updatedAtMs: 1 };
  writeTx(db, tx => {
    tx.insert(modelNode).values({ id: "studio-up", revisionId: h.revisionId, nodeId: "studio-up", kind: "room", name: "Studio" }).run();
    tx.insert(location).values({ id: "upper", kind: "floor", name: "Upper level", parentId: "house", slug: "upper", ...stamps }).run();
    tx.insert(location).values({
      id, kind: "room", name: "Studio", parentId: "upper", slug: "upper-studio",
      modelNodeId: "studio-up", modelRevisionId: h.revisionId, ...stamps,
    }).run();
  });
  const page = (offset: number) => searchRecords(db, "Studio", { kind: "rooms", limit: 1, offset })[0];
  const queries = vi.spyOn(sqlite, "prepare");
  try {
    expect(page(0)).toMatchObject({ hasMore: true, hits: [{
      id: "studio", href: "/house?sel=room:r-test", secondary: "Lower level · Show in House",
      alternate: { text: "Equipment", label: "Equipment in Studio · Lower level", href: "/equipment?location=studio" },
    }] });
    expect(queries).toHaveBeenCalledTimes(2);
  } finally {
    queries.mockRestore();
  }
  expect(page(1)).toMatchObject({ hasMore: true, hits: [{
    id, href: "/house?sel=room:studio-up", secondary: "Upper level · Show in House",
    alternate: { text: "Equipment", label: "Equipment in Studio · Upper level", href: "/equipment?location=studio%2F2%20%26%20loft" },
  }] });
  expect(page(2)).toMatchObject({ hasMore: false, hits: [{ id: "former", href: "/equipment?location=former" }] });
  expect(page(2)?.hits[0]).not.toHaveProperty("alternate");
  expect(page(3)).toBeUndefined();
});

it("opens a scoped equipment directory for places without a trustworthy position", () => {
  const { db } = h.handle;
  const ids = ["former", "flagged", "wrong", "garage-floor", "home", "gone"];
  const links = locationRecordLinks(db, ids);
  expect(installedMapMatches(db, { modelId: h.modelId, fingerprint: `test-${h.revisionId}` })).toBe(true);
  expect(installedMapMatches(db, { modelId: h.modelId, fingerprint: "other-package" })).toBe(false);
  expect(mappedHouseLocations(db, ids).size).toBe(0);
  expect(links.get("home")?.href).toBe("/house");
  const property = searchRecords(db, "Fixture property", { kind: "rooms" })[0]?.hits[0];
  expect(property).toMatchObject({ id: "home", href: "/house" });
  expect(property).not.toHaveProperty("alternate");
  expect(links.has("gone")).toBe(false);
  for (const id of ids.slice(0, 4)) expect(links.get(id)?.href).toBe(`/equipment?location=${id}`);
  expect(equipmentLocationScope(db, "house")?.ids).toEqual(new Set(["house","lower","studio","former","flagged","wrong"]));
  expect(equipmentLocationScope(db, "gone")).toBeNull();
  writeTx(db, tx => tx.update(householdSetting).set({ currentModelId: "different-model" }).where(eq(householdSetting.id,"household")).run());
  expect(mappedHouseLocations(db).size).toBe(0);
  const stale = searchRecords(db, "Studio", { kind: "rooms" })[0]?.hits[0];
  expect(stale).toMatchObject({ href: "/equipment?location=studio", secondary: "Lower level · Equipment list" });
  expect(stale).not.toHaveProperty("alternate");
});

it("distinguishes a mapped room from a reference level in system members and choices", () => {
  const { db } = h.handle;
  const room = seedAsset(h.handle, "Room sensor");
  const level = seedAsset(h.handle, "Outdoor sensor");
  writeTx(db, tx => {
    tx.insert(system).values({ id: "sensors", name: "Sensors", kind: "other", createdAtMs: 1, updatedAtMs: 1 }).run();
    for (const [assetId, modelNodeId] of [[room, "r-test"], [level, "f-test"]] as const) {
      tx.insert(systemAsset).values({ systemId: "sensors", assetId }).run();
      tx.insert(assetPlacement).values({
        id: assetId, assetId, modelRevisionId: h.revisionId, modelNodeId,
        posX: 1, posY: 1, posZ: 1, createdAtMs: 1, updatedAtMs: 1,
      }).run();
    }
  });
  const result = listSystems(db)[0]!;
  expect(result.memberLocationNames).toEqual(["Studio"]);
  expect(result.declaredLocations).toEqual([]);
  expect(result.members).toMatchObject([
    { assetId: level, mappedKind: "floor", locationId: "lower", locationName: "Lower level", parentName: "Fixture house" },
    { assetId: room, mappedKind: "room", locationId: "studio", locationName: "Studio", parentName: "Lower level" },
  ]);
  expect(systemEquipmentOptions(db)).toMatchObject([
    { id: level, mappedKind: "floor", parentName: "Fixture house", coverageRoomId: null },
    { id: room, mappedKind: "room", parentName: "Lower level", coverageRoomId: "studio" },
  ]);
  writeTx(db, tx => tx.update(assetPlacement).set({ needsReconciliation: true }).where(eq(assetPlacement.id, room)).run());
  const stale = listSystems(db)[0]!;
  expect(stale.memberLocationNames).toEqual([]);
  expect(stale.members.find(row => row.assetId === room)).toMatchObject({
    locationId: null, locationName: null, parentName: null, mappedKind: null,
  });
  expect(systemEquipmentOptions(db, [room])).toMatchObject([{ id: room, parentName: null, coverageRoomId: null }]);
});

it("keeps duplicate room names on separate floors and historical members out of current places in three queries", () => {
  const { db, sqlite } = h.handle;
  const lower = seedAsset(h.handle, "Fan");
  const upper = seedAsset(h.handle, "Fan");
  const other = seedAsset(h.handle, "Switch");
  const retired = seedAsset(h.handle, "Retired gauge");
  const replaced = seedAsset(h.handle, "Former fan");
  const stamps = { createdAtMs: 1, updatedAtMs: 1 };
  writeTx(db, tx => {
    tx.insert(location).values({ id: "upper", name: "Upper level", kind: "floor", slug: "upper", parentId: "house", ...stamps }).run();
    tx.insert(location).values({ id: "upstairs", name: "Studio", kind: "room", slug: "upstairs", parentId: "upper", ...stamps }).run();
    tx.update(asset).set({ locationId: "studio", replacesAssetId: replaced }).where(eq(asset.id, lower)).run();
    tx.update(asset).set({ locationId: "studio" }).where(eq(asset.id, other)).run();
    tx.update(asset).set({ locationId: "upstairs", status: "planned" }).where(eq(asset.id, upper)).run();
    tx.update(asset).set({ locationId: "yard", status: "retired", removedOn: "2026-09-10" }).where(eq(asset.id, retired)).run();
    tx.update(asset).set({ locationId: "garage", status: "removed", removedOn: "2026-09-10", replacedByAssetId: lower })
      .where(eq(asset.id, replaced)).run();
    tx.insert(system).values([
      { id: "fans", name: "Fans", kind: "ventilation", ...stamps },
      { id: "lights", name: "Lights", kind: "electrical", ...stamps },
    ]).run();
    tx.insert(systemAsset).values([lower, upper, other, retired, replaced].map(assetId => ({
      systemId: "fans", assetId, role: assetId === lower ? "Extract" : null,
    }))).run();
    tx.insert(systemAsset).values({ systemId: "lights", assetId: other, role: "Control" }).run();
    tx.insert(systemLocation).values([
      { systemId: "fans", locationId: "upstairs" }, { systemId: "fans", locationId: "studio" },
    ]).run();
  });
  const queries = vi.spyOn(sqlite, "prepare");
  try {
    const [fans, lights] = listSystems(db);
    expect(queries).toHaveBeenCalledTimes(3);
    expect(fans?.memberLocationNames).toEqual(["Lower level · Studio", "Upper level · Studio"]);
    expect(fans?.declaredLocations).toEqual([
      { id: "studio", name: "Studio", parentName: "Lower level" },
      { id: "upstairs", name: "Studio", parentName: "Upper level" },
    ]);
    expect(fans?.members).toHaveLength(5);
    expect(fans?.members.find(row => row.assetId === lower)).toMatchObject({
      locationId: "studio", locationName: "Studio", parentName: "Lower level", role: "Extract",
    });
    expect(fans?.members.find(row => row.assetId === replaced)).toMatchObject({ replaced: true, locationId: "garage" });
    expect(lights).toMatchObject({ memberLocationNames: ["Studio"], members: [{ assetId: other, role: "Control" }] });
  } finally {
    queries.mockRestore();
  }
  expect(systemEquipmentOptions(db, [upper, lower, retired, replaced])).toMatchObject([
    { id: lower, locationName: "Studio", parentName: "Lower level", coverageRoomId: "studio" },
    { id: upper, locationName: "Studio", parentName: "Upper level", coverageRoomId: null },
  ]);
});
