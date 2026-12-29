/**
 * `GET/PUT /api/house-model/[modelId]/placements` after the mount columns were added.
 *
 * The point of the change is one sentence from `docs/model-contract.md` §3.1 that used to be a
 * confession and is now history: *"A wall-mounted sensor keeps its coordinates; it loses the record
 * of which wall."* These tests assert that it does not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const { SESSION_USER_ID } = vi.hoisted(() => ({
  SESSION_USER_ID: "01900000-0000-7000-8000-000000000001",
}));

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => ({ user: { id: SESSION_USER_ID } }),
  requireFreshSession: async () => ({ user: { id: SESSION_USER_ID } }),
  getSession: async () => ({ user: { id: SESSION_USER_ID } }),
  UnauthorizedError: class UnauthorizedError extends Error {
    readonly status = 401 as const;
  },
}));

import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { asset, assetHaLink, assetPlacement, location, modelRevision, haDevice, haEntity, haEntityState, haControlCommand, integrationStatus } from "@/db/schema";
import { GET, PARTIAL_FIELDS, PUT } from "@/app/api/house-model/[modelId]/placements/route";
import { POST as command } from "@/app/api/equipment/[assetId]/controls/route";
import { GET as workspace } from "@/app/api/house-model/workspace/route";
import { getCurrentPackage } from "@/server/house-model/package";
import { placementSnapshot } from "@/server/queries/placementSnapshot";
import type { Placement } from "@/house/model/types";
import { bodyOf, ctx, jsonRequest, seedAsset, setupHarness, teardownHarness, type Harness } from "./harness";

type PersistedPlacement = Placement & {
  mountKind: string;
  mountSurfaceId: string | null;
  mountHeightM: number | null;
  mountOffsetM: number | null;
};

let h: Harness;
let equipmentId: string;

beforeEach(async () => {
  h = await setupHarness();
  equipmentId = seedAsset(h.handle, "Humidity sensor");
});

afterEach(() => {
  teardownHarness(h);
});

const put = (placement: Record<string, unknown>) =>
  PUT(
    jsonRequest(`/api/house-model/${h.modelId}/placements`, "PUT", {
      fingerprint: h.fingerprint,
      viewMode: "normal",
      placement: { equipmentId, floorId: "f-lower", roomId: "r-l-a", ...placement },
    }),
    ctx({ modelId: h.modelId }),
  );

const list = () =>
  GET(jsonRequest(`/api/house-model/${h.modelId}/placements`, "GET"), ctx({ modelId: h.modelId }));

it("returns equipment model metadata for detection profiles after saving and reloading", async () => {
  writeTx(h.handle.db, (tx) => tx.update(asset).set({ modelName: "SML004" }).where(eq(asset.id, equipmentId)).run());
  const saved = await put({ position: [1, 1, 1], symbol: "motion_sensor", modelName: "SML001" });
  expect(saved.status).toBe(200);
  expect((await bodyOf<{ placement: PersistedPlacement }>(saved)).placement).toMatchObject({ modelName: "SML004" });
  const reloaded = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
  expect(reloaded.placements).toEqual(expect.arrayContaining([expect.objectContaining({ modelName: "SML004" })]));
});

it("returns public optics from the selected light's linked device and falls back on a crossed link", async () => {
  const seen = { firstSeenMs: 1, lastSeenMs: 1 };
  writeTx(h.handle.db, tx => {
    tx.insert(haDevice).values([
      { ...seen, deviceId: "example-device", manufacturer: "Signify Netherlands B.V.", modelCode: "9290042357", serialNumber: "example-serial" },
      { ...seen, deviceId: "other-device", manufacturer: "Example maker", model: "Unknown light" },
    ]).run();
    tx.insert(haEntity).values([
      { ...seen, registryId: "example-light-id", entityId: "light.example", deviceId: "example-device", domain: "light" },
      { ...seen, registryId: "other-light-id", entityId: "light.other", deviceId: "other-device", domain: "light" },
    ]).run();
    tx.insert(assetHaLink).values({
      id: "example-device-link", assetId: equipmentId, linkKind: "device", haDeviceId: "example-device",
      role: "primary", linkState: "active", createdAtMs: 1, updatedAtMs: 1,
    }).run();
  });
  const saved = await bodyOf<{ placement: Placement }>(await put({ position: [1, 1, 1], symbol: "ceiling_spot" }));
  expect(saved.placement.lightProfile).toEqual({ source: "model", label: "Philips Hue GU10", lumens: 345, peakCandela: 550, beamDeg: 36 });
  expect(JSON.stringify(saved)).not.toContain("example-serial");
  const listed = await bodyOf<{ placements: Placement[]; placementsRevision: string }>(await list());
  expect(listed.placements[0]?.lightProfile).toEqual(saved.placement.lightProfile);

  writeTx(h.handle.db, tx => {
    tx.insert(assetHaLink).values({
      id: "other-light-link", assetId: equipmentId, linkKind: "entity", haEntityRegistryId: "other-light-id",
      role: "status", linkState: "active", createdAtMs: 1, updatedAtMs: 1,
    }).run();
  });
  const updated = await bodyOf<typeof listed>(await list());
  expect(updated.placements[0]).toMatchObject({ entityId: "light.other", lightProfile: { source: "estimated" } });
  expect(updated.placementsRevision).not.toBe(listed.placementsRevision);
});

it("keeps confirmed room assignments independent of placement editor eligibility", async () => {
  const locationOnly = seedAsset(h.handle, "Location-only unit");
  const nameOnly = seedAsset(h.handle, "Name-only unit");
  const physical = seedAsset(h.handle, "Already placed unit");
  const secondary = seedAsset(h.handle, "Access panel only");
  const old = seedAsset(h.handle, "Obsolete placement");
  const unreconciled = seedAsset(h.handle, "Unreconciled placement");
  const timestamps = { createdAtMs: 1, updatedAtMs: 1 };
  writeTx(h.handle.db, (tx) => {
    const current = tx.select().from(modelRevision).where(eq(modelRevision.id, h.revisionId)).get()!;
    tx.update(modelRevision).set({ contentHash: h.fingerprint }).where(eq(modelRevision.id, h.revisionId)).run();
    tx.insert(modelRevision).values({ ...current, id: "obsolete-revision", status: "superseded" }).run();
    tx.insert(location).values({ id: "fixture-property", name: "Fixture", slug: "fixture-property", kind: "property", ...timestamps }).run();
    tx.insert(location).values([
      { id: "fixture-assigned-room", name: "Renamed location", slug: "fixture-assigned-room", modelNodeId: "r-l-a" },
      { id: "fixture-name-only", name: "Room A", slug: "fixture-name-only" },
    ].map(row => ({ ...row, kind: "room" as const, parentId: "fixture-property", modelRevisionId: h.revisionId, ...timestamps }))).run();
    for (const id of [equipmentId, physical, secondary, old, unreconciled]) {
      tx.update(asset).set({ locationId: "fixture-assigned-room" }).where(eq(asset.id, id)).run();
    }
    tx.update(asset).set({ locationId: "fixture-name-only" }).where(eq(asset.id, nameOnly)).run();
    const marker = {
      modelNodeId: "r-l-b", modelRevisionId: h.revisionId, posX: 3, posY: 1, posZ: 3, ...timestamps,
    };
    tx.insert(assetPlacement).values([
      { id: "fixture-location-body", assetId: locationOnly, modelNodeId: "r-l-b", modelRevisionId: h.revisionId, ...timestamps },
      { ...marker, id: "fixture-physical-body", assetId: physical },
      { ...marker, id: "fixture-access", assetId: secondary, placementKind: "access_panel" },
      { ...marker, id: "fixture-obsolete", assetId: old, modelRevisionId: "obsolete-revision" },
      { ...marker, id: "fixture-unreconciled", assetId: unreconciled, needsReconciliation: true },
    ]).run();
  });

  const base = `/api/house-model/${h.modelId}/placements`;
  const options = await bodyOf<{
    placeable: { assetId: string }[];
    roomAssignments: { assetId: string; roomId: string; sourcePlacementId?: string }[];
  }>(await GET(jsonRequest(`${base}?options=placeable`, "GET"), ctx({ modelId: h.modelId })));
  expect(options.placeable.map(row => row.assetId).sort()).toEqual([equipmentId, locationOnly, nameOnly].sort());
  expect(options.roomAssignments).toEqual(expect.arrayContaining([
    ...[equipmentId, physical, secondary, old, unreconciled].map(assetId => expect.objectContaining({ assetId, roomId: "r-l-a" })),
    expect.objectContaining({ assetId: locationOnly, roomId: "r-l-b", sourcePlacementId: "fixture-location-body" }),
  ]));
  expect(options.roomAssignments.some(row => row.assetId === nameOnly)).toBe(false);

  const drawn = await bodyOf<{ placements: Placement[] }>(await list());
  expect(drawn.placements).toEqual(expect.arrayContaining([
    expect.objectContaining({ equipmentId: physical, id: "fixture-physical-body", roomId: "r-l-b", placementKind: "body", isCurrentPlacement: true }),
    expect.objectContaining({ equipmentId: secondary, roomId: "r-l-b", placementKind: "access_panel", isCurrentPlacement: true }),
    ...[old, unreconciled].map(assetId => expect.objectContaining({ equipmentId: assetId, roomId: "r-l-b", isCurrentPlacement: false })),
  ]));
});

describe("atomic equipment and tree creation", () => {
  function mapLocations() {
    const times = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(h.handle.db, tx => {
      tx.update(modelRevision).set({ contentHash: h.fingerprint }).where(eq(modelRevision.id, h.revisionId)).run();
      tx.insert(location).values({ id: "site", name: "Site", slug: "site", kind: "property", ...times }).run();
      tx.insert(location).values({
        id: "lower", name: "Lower", slug: "lower", kind: "floor", parentId: "site",
        modelRevisionId: h.revisionId, modelNodeId: "f-lower", ...times,
      }).run();
      tx.insert(location).values({
        id: "room-a", name: "Room A", slug: "room-a", kind: "room", parentId: "lower",
        modelRevisionId: h.revisionId, modelNodeId: "r-l-a", ...times,
      }).run();
    });
  }

  function equipmentRequest(id: string, roomId: string | null) {
    return PUT(jsonRequest(`/api/house-model/${h.modelId}/placements`, "PUT", {
      fingerprint: h.fingerprint,
      viewMode: "normal",
      newEquipment: { name: "Synthetic bench", category: "other", notes: null },
      placement: {
        id, equipmentId: id, floorId: "f-lower", roomId, symbol: "generic",
        position: roomId ? [1, 0, 1] : [8, 0.4, 6.5],
      },
    }), ctx({ modelId: h.modelId }));
  }

  it("keeps a yard marker's reference floor without assigning it as a location, even on retry", async () => {
    mapLocations();
    const id = randomUUID();
    const record = () => h.handle.db.select().from(asset).where(eq(asset.id, id)).get();
    const marker = () => h.handle.db.select().from(assetPlacement).where(eq(assetPlacement.id, id)).get();
    expect((await equipmentRequest(id, null)).status).toBe(200);
    expect(record()?.locationId).toBeNull();
    expect(marker()).toMatchObject({ modelNodeId: "f-lower", posX: 8, posY: 0.4, posZ: 6.5 });

    writeTx(h.handle.db, tx => {
      tx.update(asset).set({ locationId: "site" }).where(eq(asset.id, id)).run();
      tx.update(assetPlacement).set({ updatedAtMs: 1 }).where(eq(assetPlacement.id, id)).run();
    });
    expect((await equipmentRequest(id, null)).status).toBe(200);
    expect(record()?.locationId).toBe("site");
    expect(marker()?.updatedAtMs).toBe(1);
    expect((await equipmentRequest(id, "r-l-a")).status).toBe(409);
    expect(marker()?.modelNodeId).toBe("f-lower");
  });

  it("records only mapped rooms from the current package that need no reconciliation", async () => {
    mapLocations();
    async function placeInRoom() {
      const id = randomUUID();
      const response = await equipmentRequest(id, "r-l-a");
      expect(response.status).toBe(200);
      expect(h.handle.db.select().from(assetPlacement).where(eq(assetPlacement.id, id)).get()?.modelNodeId).toBe("r-l-a");
      return h.handle.db.select().from(asset).where(eq(asset.id, id)).get()?.locationId;
    }
    expect(await placeInRoom()).toBe("room-a");
    writeTx(h.handle.db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, "room-a")).run());
    expect(await placeInRoom()).toBeNull();
    writeTx(h.handle.db, tx => {
      tx.update(location).set({ needsReconciliation: false }).where(eq(location.id, "room-a")).run();
      tx.update(modelRevision).set({ contentHash: "old-package" }).where(eq(modelRevision.id, h.revisionId)).run();
    });
    expect(await placeInRoom()).toBeNull();
  });

  it("creates manual equipment with its chosen category and physical representation",async()=>{
    const id=randomUUID();
    const result=await PUT(jsonRequest(`/api/house-model/${h.modelId}/placements`,"PUT",{fingerprint:h.fingerprint,viewMode:"normal",newEquipment:{name:"Synthetic pump",category:"plumbing",notes:"Installation instructions"},placement:{id,equipmentId:id,floorId:"f-lower",roomId:"r-l-a",position:[1,0,1],symbol:"generic",locationNote:"Beside the hatch"}}),ctx({modelId:h.modelId}));
    expect(result.status).toBe(200);
    expect(h.handle.db.select().from(asset).where(eq(asset.id,id)).get()).toMatchObject({name:"Synthetic pump",category:"plumbing",notes:"Installation instructions",isVirtual:false});
    expect(h.handle.db.select().from(assetPlacement).where(eq(assetPlacement.assetId,id)).get()).toMatchObject({locationNote:"Beside the hatch",symbol:"generic"});
    expect(h.handle.sqlite.prepare("SELECT count(*) AS n FROM asset_ha_link WHERE asset_id=?").get(id)).toEqual({n:0});
  });
  function treeRequest(id:string,position=[1,0,1]){
    return PUT(jsonRequest(`/api/house-model/${h.modelId}/placements`,"PUT",{fingerprint:h.fingerprint,viewMode:"normal",newTree:{name:"Synthetic apple tree",notes:"Planted in spring"},placement:{id,equipmentId:id,floorId:"f-lower",roomId:"r-l-a",position,symbol:"tree",treeHeightM:3.5}}),ctx({modelId:h.modelId}));
  }
  it("creates a documented tree and placement together and safely replays a save",async()=>{
    const id=randomUUID();
    expect((await treeRequest(id)).status).toBe(200);
    expect(h.handle.db.select().from(asset).where(eq(asset.id,id)).get()).toMatchObject({name:"Synthetic apple tree",category:"outdoor",notes:"Planted in spring"});
    expect(h.handle.db.select().from(assetPlacement).where(eq(assetPlacement.assetId,id)).get()).toMatchObject({symbol:"tree",treeHeightM:3.5});
    expect((await treeRequest(id)).status).toBe(200);
    expect(h.handle.db.select().from(assetPlacement).where(eq(assetPlacement.assetId,id)).all()).toHaveLength(1);
  });
  it("rejects a stale tree creation retry after moving the marker normally", async () => {
    const id = randomUUID();
    expect((await treeRequest(id)).status).toBe(200);
    expect((await put({ id, equipmentId: id, position: [2, 0, 1], symbol: "tree", treeHeightM: 3.5 })).status).toBe(200);
    const retry = await treeRequest(id);
    expect(retry.status).toBe(409);
    expect(h.handle.db.select().from(assetPlacement).where(eq(assetPlacement.id, id)).get()).toMatchObject({
      posX: 2, posY: 0, posZ: 1, symbol: "tree", treeHeightM: 3.5,
    });
  });
  it("leaves no tree after invalid placement or a failed placement insert",async()=>{
    const id=randomUUID();
    expect((await treeRequest(id,[999,0,0])).status).toBe(400);
    expect(h.handle.db.select().from(asset).where(eq(asset.id,id)).get()).toBeUndefined();
    h.handle.sqlite.exec("CREATE TRIGGER reject_tree_placement BEFORE INSERT ON asset_placement BEGIN SELECT RAISE(ABORT,'synthetic placement failure'); END");
    expect((await treeRequest(id)).status).toBe(500);
    expect(h.handle.db.select().from(asset).where(eq(asset.id,id)).get()).toBeUndefined();
  });
});

describe("placement mount round trip", () => {
  it("keeps which wall a wall mount is on, with its height and standoff", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement; partialFields: string[] }>(
      await put({
        position: [1.2, 1.4, 0.52],
        mount: { kind: "wall", surfaceId: "s-w-l-ab--r-l-a", height: 1.4, offset: 0.02 },
        locationNote: "Left of the hatch, above the manifold",
      }),
    );

    expect(created.placement.mount).toEqual({
      kind: "wall",
      surfaceId: "s-w-l-ab--r-l-a",
      height: 1.4,
      offset: 0.02,
    });
    expect(created.placement.surfaceId).toBe("s-w-l-ab--r-l-a");
    expect(created.placement.locationNote).toBe("Left of the hatch, above the manifold");
    // Nothing is partial any more: the HA entity link is joined in rather than reported missing.
    expect(created.partialFields).toEqual([]);

    const row = h.handle.db.select().from(assetPlacement).all()[0];
    expect(row?.mountKind).toBe("wall");
    expect(row?.mountSurfaceId).toBe("s-w-l-ab--r-l-a");
    expect(row?.mountHeightM).toBe(1.4);
    expect(row?.mountOffsetM).toBe(0.02);
    expect(row?.locationNote).toBe("Left of the hatch, above the manifold");

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.mount).toEqual({
      kind: "wall",
      surfaceId: "s-w-l-ab--r-l-a",
      height: 1.4,
      offset: 0.02,
    });
    expect(listed.placements[0]?.mountKind).toBe("wall");
  });

  it("still defaults to a floor mount measured from the room's own floor elevation", async () => {
    // r-l-b sits 0.2 m below the lower-floor datum in the fixture's floorDatums.
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ position: [3, 0.8, 3], roomId: "r-l-b" }),
    );
    expect(created.placement.mountKind).toBe("floor");
    expect(created.placement.mount.kind).toBe("floor");
    expect(created.placement.mount.height).toBeCloseTo(1, 3);
  });

  it("stores a ceiling mount and answers it as a ceiling mount", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({
        position: [1.5, 2.4, 1.5],
        mount: { kind: "ceiling", surfaceId: "s-r-l-a-ceiling", height: 2.4, offset: 0.01 },
      }),
    );
    // It used to come back narrowed to a wall mount, because the workspace's union had no name
    // for a ceiling. It has one now — which is what makes an eave fixture expressible.
    expect(created.placement.mountKind).toBe("ceiling");
    expect(created.placement.mount).toMatchObject({
      kind: "ceiling",
      surfaceId: "s-r-l-a-ceiling",
      height: 2.4,
      offset: 0.01,
    });
    expect(h.handle.db.select().from(assetPlacement).all()[0]?.mountKind).toBe("ceiling");
  });

  it("stores a free mount as free, rather than flattening it to a floor mount", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ position: [1.5, 1.8, 1.5], mount: { kind: "free", height: 1.8 } }),
    );
    expect(created.placement.mountKind).toBe("free");
    expect(created.placement.mount).toMatchObject({ kind: "free" });
  });

  it("round-trips the chosen symbol, and leaves it null when nobody chose", async () => {
    const withSymbol = await bodyOf<{ placement: PersistedPlacement & { symbol: string | null } }>(
      await put({ position: [1.5, 0.4, 1.5], symbol: "lamp_post" }),
    );
    expect(withSymbol.placement.symbol).toBe("lamp_post");

    const listed = await bodyOf<{ placements: (PersistedPlacement & { symbol: string | null })[] }>(
      await list(),
    );
    expect(listed.placements[0]?.symbol).toBe("lamp_post");

    // Clearing it hands the decision back to the view's inference.
    const cleared = await bodyOf<{ placement: PersistedPlacement & { symbol: string | null } }>(
      await put({ position: [1.5, 0.4, 1.5], symbol: null }),
    );
    expect(cleared.placement.symbol).toBeNull();
  });

  it("round-trips configurable equipment dimensions through storage and reload", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({
        position: [1.5, 1.4, 1.5],
        symbol: "outdoor_wood_storage",
        ledLengthM: 1.2344,
        detectionRangeM: 7.6544,
        treeHeightM: 6.7894,
        equipmentSize: { widthM: 1.2344, depthM: 2.3456, heightM: 2.2222 },
      }),
    );
    expect(created.placement.ledLengthM).toBe(1.234);
    expect(created.placement.detectionRangeM).toBe(7.654);
    expect(created.placement.treeHeightM).toBe(6.789);
    expect(created.placement.equipmentSize).toEqual({ widthM: 1.234, depthM: 2.346, heightM: 2.222 });

    const row = h.handle.db.select().from(assetPlacement).all()[0];
    expect(row?.ledLengthM).toBe(1.234);
    expect(row?.detectionRangeM).toBe(7.654);
    expect(row?.treeHeightM).toBe(6.789);
    expect(JSON.parse(row?.equipmentDimensionsJson ?? "null")).toEqual({ widthM: 1.234, depthM: 2.346, heightM: 2.222 });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.ledLengthM).toBe(1.234);
    expect(listed.placements[0]?.detectionRangeM).toBe(7.654);
    expect(listed.placements[0]?.treeHeightM).toBe(6.789);
    expect(listed.placements[0]?.equipmentSize).toEqual({ widthM: 1.234, depthM: 2.346, heightM: 2.222 });
  });

  it.each([
    ["LED length below range", { ledLengthM: 0.049 }],
    ["LED length above range", { ledLengthM: 20.001 }],
    ["detection range below range", { detectionRangeM: 0.099 }],
    ["detection range above range", { detectionRangeM: 30.001 }],
    ["non-number LED length", { ledLengthM: "NaN" }],
    ["non-number detection range", { detectionRangeM: "Infinity" }],
    ["tree height below range", { treeHeightM: 0.499 }],
    ["tree height above range", { treeHeightM: 30.001 }],
    ["non-number tree height", { treeHeightM: "NaN" }],
    ["equipment width below range", { equipmentSize: { widthM: 0.099, depthM: 2.5, heightM: 2.2 } }],
    ["equipment depth above range", { equipmentSize: { widthM: 1, depthM: 20.001, heightM: 2.2 } }],
    ["equipment height above range", { equipmentSize: { widthM: 1, depthM: 2.5, heightM: 10.001 } }],
  ])("refuses invalid optical dimensions: %s", async (_label, fields) => {
    const res = await put({ position: [1.5, 1.4, 1.5], ...fields });
    expect(res.status).toBe(400);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(0);
  });

  it("refuses finite-number overflow in optical dimensions", async () => {
    const res = await PUT(
      new Request(`http://localhost:3010/api/house-model/${h.modelId}/placements`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // JSON accepts an arbitrarily large exponent; parsing it produces Infinity in JavaScript.
        body: `{"fingerprint":"${h.fingerprint}","viewMode":"normal","placement":{"equipmentId":"${equipmentId}","floorId":"f-lower","roomId":"r-l-a","position":[1.5,1.4,1.5],"ledLengthM":1e999}}`,
      }),
      ctx({ modelId: h.modelId }),
    );
    expect(res.status).toBe(400);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(0);
  });

  it("preserves stored configurable dimensions when an older client omits them", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ position: [1.5, 1.4, 1.5], symbol: "outdoor_wood_storage", ledLengthM: 2.5, detectionRangeM: 8, treeHeightM: 9, equipmentSize: { widthM: 1.2, depthM: 3, heightM: 2.4 } }),
    );
    const updated = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ id: created.placement.id, position: [1.6, 1.4, 1.5], symbol: "outdoor_wood_storage" }),
    );
    expect(updated.placement.ledLengthM).toBe(2.5);
    expect(updated.placement.detectionRangeM).toBe(8);
    expect(updated.placement.treeHeightM).toBe(9);
    expect(updated.placement.equipmentSize).toEqual({ widthM: 1.2, depthM: 3, heightM: 2.4 });
  });

  it("round-trips solar-panel dimensions and tilt through storage and reload", async () => {
    const solarPanel = { widthM: 1.234, lengthM: 1.987, thicknessM: 0.055, tiltDeg: 32.5 };
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({
        position: [1.5, 2.4, 1.5],
        symbol: "solar_panel",
        solarPanel,
        mount: { kind: "free", height: 2.4, surfaceId: "s-r-l-a-ceiling" },
      }),
    );
    expect(created.placement.solarPanel).toEqual(solarPanel);

    const row = h.handle.db.select().from(assetPlacement).all()[0];
    expect(JSON.parse(row?.solarPanelJson ?? "null")).toEqual(solarPanel);

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.solarPanel).toEqual(solarPanel);
  });

  it("uses physical panel defaults when a solar-panel placement omits its config", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ position: [1.5, 2.4, 1.5], symbol: "solar_panel" }),
    );
    expect(created.placement.solarPanel).toEqual({
      widthM: 1.1,
      lengthM: 1.8,
      thicknessM: 0.04,
      tiltDeg: 0,
    });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.solarPanel).toEqual(created.placement.solarPanel);
  });

  it.each([
    ["width below range", { widthM: 0.099, lengthM: 1.8, thicknessM: 0.04, tiltDeg: 0 }],
    ["length above range", { widthM: 1.1, lengthM: 10.001, thicknessM: 0.04, tiltDeg: 0 }],
    ["thickness below range", { widthM: 1.1, lengthM: 1.8, thicknessM: 0.004, tiltDeg: 0 }],
    ["tilt above range", { widthM: 1.1, lengthM: 1.8, thicknessM: 0.04, tiltDeg: 90.001 }],
    ["non-finite width", { widthM: null, lengthM: 1.8, thicknessM: 0.04, tiltDeg: 0 }],
  ])("refuses invalid solar-panel config: %s", async (_label, solarPanel) => {
    const res = await put({
      position: [1.5, 2.4, 1.5],
      symbol: "solar_panel",
      solarPanel,
    });
    expect(res.status).toBe(400);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(0);
  });

  it("clears solar-panel config when the placement changes to another symbol", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ position: [1.5, 2.4, 1.5], symbol: "solar_panel" }),
    );
    await put({ id: created.placement.id, position: [1.5, 0.4, 1.5], symbol: "lamp_post" });

    expect(h.handle.db.select().from(assetPlacement).all()[0]?.solarPanelJson).toBeNull();
    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.solarPanel).toBeNull();
  });

  it("refuses a wall mount on a surface that is not a wall", async () => {
    const res = await put({
      position: [1.5, 1.4, 1.5],
      mount: { kind: "wall", surfaceId: "s-r-l-a-ceiling", height: 1.4, offset: 0.02 },
    });
    expect(res.status).toBe(400);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({
      error: "mount_surface_kind_mismatch",
    });
  });

  it("refuses a mount surface the package does not know", async () => {
    const res = await put({
      position: [1.5, 1.4, 1.5],
      mount: { kind: "wall", surfaceId: "s-nope", height: 1.4, offset: 0.02 },
    });
    expect(res.status).toBe(400);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({ error: "unknown_surface" });
  });

  it("refuses a photo id that is not an attachment", async () => {
    const res = await put({ position: [1.5, 0.4, 1.5], photoId: "not-an-attachment" });
    expect(res.status).toBe(409);
    expect(await bodyOf<{ error: string }>(res)).toMatchObject({ error: "unknown_attachment" });
  });

  it("still refuses a presentation coordinate", async () => {
    const res = await PUT(
      jsonRequest(`/api/house-model/${h.modelId}/placements`, "PUT", {
        fingerprint: h.fingerprint,
        viewMode: "exploded",
        placement: { equipmentId, floorId: "f-lower", position: [1, 0.4, 1] },
      }),
      ctx({ modelId: h.modelId }),
    );
    expect(res.status).toBe(422);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(0);
  });

  it("reports nothing as partial, the HA entity link included", () => {
    expect(PARTIAL_FIELDS).not.toContain("mount");
    expect(PARTIAL_FIELDS).not.toContain("locationNote");
    expect(PARTIAL_FIELDS).not.toContain("photoId");
    // It was listed here while the endpoint hardcoded `entityId: null`, which left the whole live
    // layer in the 3D view dark: the stream subscribes to exactly these ids.
    expect(PARTIAL_FIELDS).not.toContain("entityId");
  });
});

/**
 * Outdoor equipment: a yard lamp or an eave spot sits outside every room footprint, because the
 * package's `rooms` are interior only. The endpoint always accepted it; the workspace used to
 * refuse to save it, which made every outdoor fixture unplaceable.
 */
describe("placement outside every room", () => {
  it("stores a placement with no room, anchored to the floor", async () => {
    const created = await bodyOf<{ placement: PersistedPlacement }>(
      await put({ position: [8, 0.4, 6.5], roomId: null, locationNote: "In the eave, above the wood store" }),
    );

    expect(created.placement.roomId).toBeNull();
    expect(created.placement.floorId).toBe("f-lower");
    expect(created.placement.locationNote).toBe("In the eave, above the wood store");

    const row = h.handle.db.select().from(assetPlacement).all()[0];
    // The anchor is the floor node, which is what `resolveNode` falls back to when no room
    // contains the point.
    expect(row?.modelNodeId).toBe("f-lower");

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements).toHaveLength(1);
    expect(listed.placements[0]?.roomId).toBeNull();
  });
});

/**
 * `?options=placeable` is how the workspace learns what there is left to place. Without it,
 * equipment imported from Home Assistant appeared nowhere: the tree and search both read
 * `placements`, which only ever holds things already placed.
 */
describe("placeable equipment options", () => {
  const placeable = () =>
    GET(
      jsonRequest(`/api/house-model/${h.modelId}/placements?options=placeable`, "GET"),
      ctx({ modelId: h.modelId }),
    );

  it("lists equipment that has no placement yet", async () => {
    const body = await bodyOf<{ placeable: { assetId: string; name: string }[] }>(await placeable());
    expect(body.placeable.map((e) => e.assetId)).toContain(equipmentId);
  });

  it("drops it once it has coordinates", async () => {
    await put({ position: [1.5, 0.4, 1.5] });
    const body = await bodyOf<{ placeable: { assetId: string }[] }>(await placeable());
    expect(body.placeable.map((e) => e.assetId)).not.toContain(equipmentId);
  });

  it("still offers equipment whose placement is a location-only record", async () => {
    // No coordinates: nothing to draw, so it still needs placing.
    h.handle.db
      .insert(assetPlacement)
      .values({
        id: "loc-only",
        assetId: equipmentId,
        modelRevisionId: h.revisionId,
        modelNodeId: "f-lower",
        posX: null,
        posY: null,
        posZ: null,
        placementKind: "body",
        mountKind: "floor",
        createdAtMs: 1,
        createdBy: SESSION_USER_ID,
        updatedAtMs: 1,
        updatedBy: SESSION_USER_ID,
      })
      .run();

    const body = await bodyOf<{ placeable: { assetId: string }[] }>(await placeable());
    expect(body.placeable.map((e) => e.assetId)).toContain(equipmentId);
  });
});

/**
 * The Home Assistant link, joined into the placement.
 *
 * This endpoint used to answer `entityId: null` unconditionally. The consequence was not cosmetic:
 * `useHaStream` builds its SSE subscription purely from these ids, so the workspace never opened a
 * stream — every marker stayed "unlinked" grey, no battery or state badge ever appeared, and the
 * inspector told the household an entity was not linked when it was.
 */
describe("the HA entity link on a placement", () => {
  const linkEntity = (
    assetId: string,
    registryId: string,
    entityId: string,
    over: { role?: string; linkState?: string } = {},
  ) => {
    const at = 1_700_000_000_000;
    h.handle.sqlite
      .prepare(
        `INSERT INTO ha_entity (registry_id, entity_id, domain, first_seen_ms, last_seen_ms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(registryId, entityId, entityId.split(".")[0], at, at);
    h.handle.sqlite
      .prepare(
        `INSERT INTO asset_ha_link
           (id, asset_id, link_kind, ha_entity_registry_id, role, link_state,
            created_at_ms, created_by, updated_at_ms, updated_by)
         VALUES (?, ?, 'entity', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `link-${registryId}`,
        assetId,
        registryId,
        over.role ?? "primary",
        over.linkState ?? "active",
        at,
        SESSION_USER_ID,
        at,
        SESSION_USER_ID,
      );
  };

  it("shares an account and model scoped revision with the Quest poll, independent of changing samples", async () => {
    const revision = async () => {
      const result = await list();
      expect(result.headers.get("cache-control")).toContain("no-store");
      const data = await bodyOf<{ placementsRevision: string }>(result);
      expect(data).toMatchObject({ accountId: SESSION_USER_ID, fingerprint: h.fingerprint, modelId: h.modelId });
      const poll = await bodyOf<{ placementsRevision: string }>(await workspace(jsonRequest("/api/house-model/workspace", "GET"), {}));
      expect(poll).not.toHaveProperty("placements");
      expect(poll.placementsRevision).toMatch(/^[a-f0-9]{64}$/);
      expect(data.placementsRevision).toBe(poll.placementsRevision);
      return data.placementsRevision;
    };
    const empty = await revision();
    const saved = await bodyOf<{ placement: Placement }>(await put({ position: [1, 1, 1] }));
    const first = await revision();
    expect(first).not.toEqual(empty);
    const pkg = (await getCurrentPackage())!;
    expect(placementSnapshot(h.handle.db, pkg, "other-account").placementsRevision).not.toBe(first);
    expect(placementSnapshot(h.handle.db, { ...pkg, fingerprint: "other-package" }, SESSION_USER_ID).placementsRevision).not.toBe(first);
    linkEntity(equipmentId, "reg-change", "sensor.original");
    const linked = await revision();
    expect(linked).not.toBe(first);
    const exec = (sql: string) => writeTx(h.handle.db, () => h.handle.sqlite.exec(sql));
    exec(`INSERT INTO ha_entity_state(entity_id,registry_id,state,attributes_json,last_changed_ms,last_updated_ms,observed_at_ms)
      VALUES ('sensor.original','reg-change','0','{}',1,1,1)`);
    exec("UPDATE ha_entity_state SET state='42', last_updated_ms=10, observed_at_ms=11");
    expect(await revision()).toBe(linked);
    exec(`UPDATE ha_entity_state SET attributes_json='{"unit_of_measurement":"%"}'`);
    const changedUnit = await revision();
    expect(changedUnit).not.toBe(linked);
    exec("UPDATE ha_entity SET entity_id='sensor.renamed' WHERE registry_id='reg-change'");
    const renamed = await revision();
    expect(renamed).not.toBe(changedUnit);
    await put({ id: saved.placement.id, position: [2, 1, 1] });
    const moved = await revision();
    expect(moved).not.toBe(renamed);
    writeTx(h.handle.db, tx => tx.update(asset).set({ name: "Renamed unit" }).where(eq(asset.id, equipmentId)).run());
    expect(await revision()).not.toBe(moved);
    writeTx(h.handle.db, tx => tx.delete(assetPlacement).where(eq(assetPlacement.assetId, equipmentId)).run());
    expect(await revision()).toBe(empty);
  });

  it("rechecks the exact picked marker before queuing a command and can replay its receipt after movement", async () => {
    const { db } = h.handle;
    const registryId = "fixture-light";
    const entityId = "light.fixture";
    const now = Date.now();
    writeTx(db, tx => {
      linkEntity(equipmentId, registryId, entityId, { role: "control" });
      tx.update(modelRevision).set({ contentHash: h.fingerprint }).where(eq(modelRevision.id, h.revisionId)).run();
      tx.update(integrationStatus).set({ state: "subscribed", updatedAtMs: now, heartbeatAtMs: now }).where(eq(integrationStatus.id, "ha")).run();
      tx.insert(haEntityState).values({ entityId, registryId, state: "off", attributesJson: "{}",
        lastChangedMs: now, lastUpdatedMs: now, observedAtMs: now }).run();
    });
    expect((await put({ position: [1, 1, 1] })).status).toBe(200);
    const pick = async () => {
      const { placements } = await bodyOf<{ placements: { id: string; placementRevision: string }[] }>(await list());
      const marker = placements[0]!;
      expect(marker.placementRevision).toMatch(/^[a-f0-9]{64}$/);
      return { id: marker.id, revision: marker.placementRevision };
    };
    const placement = await pick();
    const send = (target: typeof placement, requestId: string = randomUUID()) =>
      command(jsonRequest(`/api/equipment/${equipmentId}/controls`, "POST", {
        requestId, registryId, placement: target, command: { type: "turn_on" },
      }), ctx({ assetId: equipmentId }));
    const pkg = (await getCurrentPackage())!;
    const wrongAccount = placementSnapshot(db, pkg, "other-account").placements[0]!.placementRevision!;
    expect((await send({ ...placement, revision: wrongAccount })).status).toBe(409);
    expect((await send({ ...placement, id: "another-marker" })).status).toBe(409);
    expect(db.select().from(haControlCommand).all()).toHaveLength(0);
    const requestId = randomUUID();
    const accepted = await send(placement, requestId);
    expect(accepted.status).toBe(202);
    const receipt = await accepted.json();
    // Same timestamp possible, so a physical move must count even without a timestamp bump.
    writeTx(db, tx => tx.update(assetPlacement).set({ posX: 2 }).where(eq(assetPlacement.id, placement.id)).run());
    const rejected = await send(placement);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: "placement_changed" });
    expect(await (await send(placement, requestId)).json()).toEqual(receipt);
    const current = await pick();
    expect((await send(current)).status).toBe(202);
    writeTx(db, tx => tx.update(assetPlacement).set({ needsReconciliation: true }).where(eq(assetPlacement.id, placement.id)).run());
    expect((await send(current)).status).toBe(409);
    expect(db.select().from(haControlCommand).all()).toHaveLength(2);
  });

  it("answers the entity id the stream needs", async () => {
    linkEntity(equipmentId, "reg-1", "sensor.utility_humidity");
    await put({ position: [1.5, 0.4, 1.5] });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.entityId).toBe("sensor.utility_humidity");
  });

  it("reads the entity id from the registry, not from the link's stale snapshot", async () => {
    // Rule 8: the link is bound by registry id; `entity_id_snapshot` is a paper trail that goes
    // stale the moment somebody renames the entity in Home Assistant.
    linkEntity(equipmentId, "reg-2", "sensor.new_name");
    h.handle.sqlite
      .prepare(`UPDATE asset_ha_link SET entity_id_snapshot = 'sensor.old_name'`)
      .run();
    await put({ position: [1.5, 0.4, 1.5] });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.entityId).toBe("sensor.new_name");
    expect(listed.placements[0]?.linkedEntities?.[0]).toMatchObject({
      entityId: "sensor.new_name",
      registryId: "reg-2",
    });
  });

  it("treats a renamed link as live, because renaming is what produces that state", async () => {
    linkEntity(equipmentId, "reg-3", "sensor.renamed_one", { linkState: "renamed" });
    await put({ position: [1.5, 0.4, 1.5] });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.entityId).toBe("sensor.renamed_one");
  });

  it("prefers the primary role when an asset carries several links", async () => {
    linkEntity(equipmentId, "reg-4", "sensor.secondary", { role: "status" });
    linkEntity(equipmentId, "reg-5", "sensor.the_primary", { role: "primary" });
    h.handle.sqlite
      .prepare(`UPDATE ha_entity SET name = 'Room humidity', device_class = 'humidity', unit_of_measurement = '%' WHERE registry_id = 'reg-5'`)
      .run();
    await put({ position: [1.5, 0.4, 1.5] });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.entityId).toBe("sensor.the_primary");
    expect(listed.placements[0]?.linkedEntities).toEqual([
      {
        entityId: "sensor.the_primary",
        registryId: "reg-5",
        role: "primary",
        source: "entity",
        name: "Room humidity",
        deviceClass: "humidity",
        unit: "%",
      },
      {
        entityId: "sensor.secondary",
        registryId: "reg-4",
        role: "status",
        source: "entity",
        name: null,
        deviceClass: null,
        unit: null,
      },
    ]);
  });

  it("keeps an explicit role when a device link expands the same entity, and skips disabled siblings", async () => {
    const at = 1_700_000_000_000;
    h.handle.sqlite
      .prepare(`INSERT INTO ha_device (device_id, name, first_seen_ms, last_seen_ms) VALUES ('dev-meter', 'Meter', ?, ?)`)
      .run(at, at);
    linkEntity(equipmentId, "reg-battery", "sensor.meter_battery", { role: "battery_level" });
    h.handle.sqlite
      .prepare(`UPDATE ha_entity SET device_id = 'dev-meter', device_class = 'battery', unit_of_measurement = '%' WHERE registry_id = 'reg-battery'`)
      .run();
    h.handle.sqlite
      .prepare(`INSERT INTO ha_entity (registry_id, device_id, entity_id, domain, disabled_by, first_seen_ms, last_seen_ms)
        VALUES ('reg-signal', 'dev-meter', 'sensor.meter_signal', 'sensor', 'user', ?, ?)`)
      .run(at, at);
    h.handle.sqlite
      .prepare(`INSERT INTO ha_entity (registry_id, device_id, entity_id, domain, first_seen_ms, last_seen_ms)
        VALUES ('reg-power', 'dev-meter', 'sensor.meter_power', 'sensor', ?, ?)`)
      .run(at, at);
    h.handle.sqlite
      .prepare(`INSERT INTO asset_ha_link
        (id, asset_id, link_kind, ha_device_id, role, link_state, created_at_ms, created_by, updated_at_ms, updated_by)
        VALUES ('link-device-meter', ?, 'device', 'dev-meter', 'primary', 'active', ?, ?, ?, ?)`)
      .run(equipmentId, at, SESSION_USER_ID, at, SESSION_USER_ID);
    await put({ position: [1.5, 0.4, 1.5] });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.linkedEntities).toEqual([
      expect.objectContaining({ entityId: "sensor.meter_battery", registryId: "reg-battery", role: "battery_level", source: "entity" }),
      expect.objectContaining({ entityId: "sensor.meter_power", registryId: "reg-power", role: "primary", source: "device" }),
    ]);
    expect(listed.placements[0]?.entityId).toBe("sensor.meter_battery");
  });

  it("uses useful device states and measurement metadata without importing settings or a previous owner's label", async () => {
    const sqlite = h.handle.sqlite;
    writeTx(h.handle.db, () => {
      sqlite.prepare(`INSERT INTO ha_device(device_id,name,first_seen_ms,last_seen_ms) VALUES ('meter','Meter',1,1)`).run();
      sqlite.prepare(`INSERT INTO asset_ha_link(id,asset_id,link_kind,ha_device_id,role,link_state,created_at_ms,updated_at_ms)
        VALUES ('meter-link',?,'device','meter','primary','active',1,1)`).run(equipmentId);
      const add = sqlite.prepare(`INSERT INTO ha_entity(registry_id,entity_id,device_id,domain,entity_category,first_seen_ms,last_seen_ms)
        VALUES (?,?, 'meter',?,?,1,1)`);
      for (const [id, domain, category] of [["aaa", "binary_sensor","diagnostic"], ["temperature","sensor",null],
        ["restart","button",null], ["limit","number","config"], ["pin","text","config"], ["update","update",null],
        ["calibration","sensor","config"], ["disabled","switch","config"], ["ignored","sensor",null]] as const) {
        add.run(id, domain+"."+id, domain, category);
      }
      sqlite.prepare(`INSERT INTO ha_review(kind,registry_id,ignored,updated_at_ms,updated_by)
        VALUES ('entity','ignored',1,1,?)`).run(SESSION_USER_ID);
      const sample = sqlite.prepare(`INSERT INTO ha_entity_state(entity_id,registry_id,state,attributes_json,last_changed_ms,last_updated_ms,observed_at_ms)
        VALUES (?,?,'0',?,1,1,1)`);
      sample.run("sensor.temperature","temperature", JSON.stringify({ friendly_name:"Room temperature",device_class:"temperature",unit_of_measurement:"°C" }));
      sample.run("binary_sensor.aaa","restart", JSON.stringify({ friendly_name:"Wrong registry owner" }));
      sample.run("binary_sensor.old","aaa", JSON.stringify({ friendly_name:"Old address" }));
    });
    const saved = await bodyOf<{ placement: PersistedPlacement }>(await put({ position: [1,1,1] }));
    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    for (const result of [saved.placement, listed.placements[0]]) {
      expect(result?.entityId).toBe("sensor.temperature");
      expect(result?.linkedEntities).toEqual([
        expect.objectContaining({ registryId:"temperature", name:"Room temperature", deviceClass:"temperature", unit:"°C" }),
        expect.objectContaining({ registryId:"aaa", name:null, entityCategory:"diagnostic" }),
      ]);
    }
  });

  it("stays null for equipment with no link, rather than inventing one", async () => {
    await put({ position: [1.5, 0.4, 1.5] });
    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.entityId).toBeNull();
  });

  it("ignores a removed entity — a link to something HA no longer has is not live", async () => {
    linkEntity(equipmentId, "reg-6", "sensor.gone");
    h.handle.sqlite.prepare(`UPDATE ha_entity SET removed_at_ms = 1 WHERE registry_id = 'reg-6'`).run();
    await put({ position: [1.5, 0.4, 1.5] });

    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]?.entityId).toBeNull();
  });
});

describe("surface policy round trips", () => {
  it.each([
    { surfaceId: "s-e-roof-fx-under", kind: "ceiling", position: [-0.2, 4.95, 1] },
    { surfaceId: "s-e-l-ext-out", kind: "wall", position: [-0.02, 1.35, 1.4] },
  ])("persists a roomless $kind mount on $surfaceId", async ({ surfaceId, kind, position }) => {
    const response = await put({ position, roomId: null,
      mount: { kind, surfaceId, height: kind === "wall" ? 1.35 : 0, offset: kind === "wall" ? 0.02 : 0 } });
    expect(response.status).toBe(200);
    const listed = await bodyOf<{ placements: PersistedPlacement[] }>(await list());
    expect(listed.placements[0]).toMatchObject({ roomId: null, surfaceId, position,
      mount: { kind, surfaceId } });
  });

  it.each(["wall", "ceiling"])("rejects terrain for a %s mount", async (kind) => {
    const response = await put({ position: [1, 0, 1], roomId: null,
      mount: { kind, surfaceId: "s-e-terrain-fx", height: 0, offset: 0 } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "mount_surface_kind_mismatch" });
  });
});


describe("equipment lifecycle in the viewer", () => {
  const available = async () => bodyOf<{ placeable: { assetId: string; name: string }[] }>(
    await GET(jsonRequest(`/api/house-model/${h.modelId}/placements?options=placeable`, "GET"), ctx({ modelId: h.modelId })),
  );

  it.each(["removed", "retired", "lost"] as const)("excludes %s equipment before and after reimport without deleting history", async (status) => {
    writeTx(h.handle.db, (tx) => {
      tx.update(asset).set({ status }).where(eq(asset.id, equipmentId)).run();
    });
    const reimportedId = seedAsset(h.handle, "Humidity sensor");
    const result = await available();
    expect(result.placeable.filter((row) => row.name === "Humidity sensor").map((row) => row.assetId)).toEqual([reimportedId]);
    expect(h.handle.db.select().from(asset).where(eq(asset.id, equipmentId)).get()).toBeDefined();
    const refused = await put({ position: [1, 0, 1] });
    expect(refused.status).toBe(409);
    expect(await bodyOf<{ error: string }>(refused)).toMatchObject({ error: "equipment_not_current" });
  });

  it("hides old placed markers while preserving their historical coordinates", async () => {
    await put({ position: [1, 0, 1] });
    writeTx(h.handle.db, (tx) => tx.update(asset).set({ status: "removed" }).where(eq(asset.id, equipmentId)).run());
    expect((await bodyOf<{ placements: Placement[] }>(await list())).placements).toEqual([]);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(1);
  });

  it("excludes replaced and software units, and still offers planned physical equipment", async () => {
    const successor = seedAsset(h.handle, "Successor");
    const software = seedAsset(h.handle, "Software");
    writeTx(h.handle.db, (tx) => {
      tx.update(asset).set({ replacedByAssetId: successor }).where(eq(asset.id, equipmentId)).run();
      tx.update(asset).set({ isVirtual: true }).where(eq(asset.id, software)).run();
      tx.update(asset).set({ status: "planned" }).where(eq(asset.id, successor)).run();
    });
    expect((await available()).placeable.map((row) => row.assetId)).toEqual([successor]);
  });
});

describe("spotlight physical aim", () => {
  it("round-trips independent beam angles, preserves them for older clients, and explicitly resets", async () => {
    const initial = await bodyOf<{ placement: Placement }>(await put({
      position: [1, 1, 1], mount: { kind: "free", height: 1 }, symbol: "spike_spot",
      lightAim: { yawDeg: 42.5, pitchDeg: -23 },
    }));
    expect(initial.placement.lightAim).toEqual({ yawDeg: 42.5, pitchDeg: -23 });
    expect((await bodyOf<{ placements: Placement[] }>(await list())).placements[0]?.lightAim).toEqual(initial.placement.lightAim);
    const moved = await bodyOf<{ placement: Placement }>(await put({ id: initial.placement.id, position: [1.1, 1, 1], mount: { kind: "free", height: 1 } }));
    expect(moved.placement.lightAim).toEqual(initial.placement.lightAim);
    const reset = await bodyOf<{ placement: Placement }>(await put({ id: initial.placement.id, position: [1.1, 1, 1], mount: { kind: "free", height: 1 }, lightAim: null }));
    expect(reset.placement.lightAim).toBeNull();
  });

  it.each([{ yawDeg: 181, pitchDeg: 0 }, { yawDeg: 0, pitchDeg: 91 }, { yawDeg: "bad", pitchDeg: 0 }])("rejects invalid beam angles %j", async (lightAim) => {
    const response = await put({ position: [1, 1, 1], lightAim });
    expect(response.status).toBe(400);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(0);
  });
});

describe("other object attachment", () => {
  it.each(["s-o-l-door-reveal", "s-o-l-door-leaf", "s-e-l-step"])("round-trips a free attachment to %s", async (surfaceId) => {
    const mount = { kind: "free", surfaceId, height: 2.123 };
    const created = await bodyOf<{ placement: PersistedPlacement }>(await put({ position: [1.013, 2.123, 0.517], mount }));
    expect(created.placement.mount).toEqual(mount);
    expect(created.placement.surfaceId).toBe(surfaceId);
    const loaded = await bodyOf<{ placements: Placement[] }>(await list());
    expect(loaded.placements[0]?.mount).toEqual(mount);
    expect(loaded.placements[0]?.position).toEqual([1.013, 2.123, 0.517]);
  });

  it.each(["missing-surface", "s-e-scan-fx"])("rejects attachment to %s", async (surfaceId) => {
    const response = await put({ position: [1, 1, 1], mount: { kind: "free", surfaceId, height: 1 } });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(h.handle.db.select().from(assetPlacement).all()).toHaveLength(0);
  });
});
