import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  asset, assetHaLink, assetPlacement, attachment, attachmentLink, haDevice, haEntity, householdSetting, location,
  maintenancePlan, modelNode, system, systemAsset,
} from "@/db/schema";
import { homeSystemExample, houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { homeConnections, homeEquipmentExample } from "@/server/queries/maintenance/homeConnections";
import { seedAsset, setupHarness, teardownHarness } from "./harness";

vi.mock("server-only", () => ({}));

it("offers the largest eligible House group, using Systems order for ties and keeping climate groups separate", async () => {
  const h = await setupHarness();
  try {
    const { db } = h.handle;
    expect(homeSystemExample(db)).toBeNull();
    const stamp = { createdAtMs: 1, updatedAtMs: 1 };
    const pointer = { currentModelId: h.modelId, currentModelRevisionId: h.revisionId };
    writeTx(db, tx => {
      tx.insert(householdSetting).values({ id: "household", displayName: "Fixture", ...pointer, ...stamp })
        .onConflictDoUpdate({ target: householdSetting.id, set: pointer }).run();
      tx.insert(modelNode).values({ id: "room", revisionId: h.revisionId, nodeId: "room", kind: "room", name: "Study" }).run();
      tx.insert(system).values({ id: "existing", name: "Existing", kind: "other", ...stamp }).run();
      function place(id: string, symbol: string | null, fields: Partial<typeof asset.$inferInsert> = {}) {
        tx.insert(asset).values({ id, name: "Light", category: "electrical", status: "installed", ...stamp, ...fields }).run();
        tx.insert(assetPlacement).values({
          id, assetId: id, symbol, modelRevisionId: h.revisionId, modelNodeId: "room",
          posX: 1, posY: 1, posZ: 1, ...stamp,
        }).run();
      }
      place("heat", "radiator");
      place("fan", "fan");
      place("sensor", "motion_sensor");
      place("first", "wall_lamp");
      place("second", "ceiling_lamp", { status: "planned" });
      place("assigned", "wall_lamp");
      tx.insert(systemAsset).values({ assetId: "assigned", systemId: "existing" }).run();
      place("software", "wall_lamp", { category: "software" });
      place("virtual", "wall_lamp", { isVirtual: true });
      place("retired", "wall_lamp", { status: "retired" });
      place("old", "wall_lamp", { replacedByAssetId: "first" });
      place("inferred", null);
      place("unplaced", "wall_lamp");
      tx.update(assetPlacement).set({ posX: null, posY: null, posZ: null }).where(eq(assetPlacement.id, "unplaced")).run();
      tx.update(assetPlacement).set({ needsReconciliation: true }).where(eq(assetPlacement.id, "second")).run();
    });
    expect(homeSystemExample(db)).toBeNull();
    expect(houseGroupCandidates(db).map(row => row.id).sort()).toEqual(["fan", "first", "heat", "sensor"]);
    writeTx(db, tx => {
      tx.update(assetPlacement).set({ needsReconciliation: false }).where(eq(assetPlacement.id, "second")).run();
      tx.update(assetPlacement).set({ symbol: "sensor" }).where(eq(assetPlacement.id, "fan")).run();
    });
    expect(homeSystemExample(db)).toEqual({ value: "lights", count: 2 });
    expect(homeConnections(db)).toEqual({ example: null, membership: null, group: { value: "lights", count: 2 } });
    writeTx(db, tx => tx.update(assetPlacement).set({ symbol: "sensor" }).where(eq(assetPlacement.id, "heat")).run());
    expect(homeSystemExample(db)).toEqual({ value: "sensors", count: 3 });
    writeTx(db, tx => tx.update(system).set({ status: "decommissioned" }).where(eq(system.id, "existing")).run());
    expect(homeSystemExample(db)).toEqual({ value: "lights", count: 3 });
  } finally { teardownHarness(h); }
});

it("links the featured unit by actual active membership and never chooses between systems by name", async () => {
  const h = await setupHarness();
  try {
    const { db } = h.handle;
    const stamp = { createdAtMs: 1, updatedAtMs: 1 };
    const unit = seedAsset(h.handle, "Return fan");
    const peer = seedAsset(h.handle, "Return fan");
    const future = seedAsset(h.handle);
    const retired = seedAsset(h.handle);
    const old = seedAsset(h.handle);
    const first = newId();
    const second = newId();
    writeTx(db, tx => {
      tx.insert(haDevice).values({ deviceId: unit, name: "Extract", firstSeenMs: 1, lastSeenMs: 1 }).run();
      tx.insert(assetHaLink).values({
        id: newId(), assetId: unit, linkKind: "device", haDeviceId: unit, role: "status", linkState: "active", ...stamp,
      }).run();
      tx.update(asset).set({ status: "planned" }).where(eq(asset.id, future)).run();
      tx.update(asset).set({ status: "retired" }).where(eq(asset.id, retired)).run();
      tx.update(asset).set({ replacedByAssetId: peer }).where(eq(asset.id, old)).run();
      tx.insert(system).values([
        { id: first, name: "Extract", kind: "ventilation", ...stamp },
        { id: second, name: "Extract", kind: "ventilation", status: "decommissioned", ...stamp },
      ]).run();
      tx.insert(systemAsset).values([
        { assetId: unit, systemId: second },
        ...[peer, future, retired, old].map(assetId => ({ assetId, systemId: first })),
      ]).run();
    });
    expect(homeConnections(db)).toMatchObject({ example: { id: unit }, membership: null });
    writeTx(db, tx => { tx.insert(systemAsset).values({ assetId: unit, systemId: first }).run(); });
    expect(homeConnections(db).membership).toEqual({ kind: "single", id: first, name: "Extract", otherCount: 2 });
    writeTx(db, tx => { tx.update(system).set({ status: "active" }).where(eq(system.id, second)).run(); });
    expect(homeConnections(db).membership).toEqual({ kind: "multiple", count: 2 });
    writeTx(db, tx => {
      tx.update(system).set({ status: "decommissioned" }).where(eq(system.id, first)).run();
      tx.update(system).set({ name: "Guest wing" }).where(eq(system.id, second)).run();
    });
    expect(homeConnections(db).membership).toEqual({ kind: "single", id: second, name: "Guest wing", otherCount: 0 });
    writeTx(db, tx => { tx.update(asset).set({ replacedByAssetId: peer }).where(eq(asset.id, unit)).run(); });
    expect(homeConnections(db)).toEqual({ example: null, membership: null, group: null });
  } finally { teardownHarness(h); }
});

it("prefers an installed physical unit's own manual and distinguishes similar names", async () => {
  const h = await setupHarness();
  try {
    const { db } = h.handle;
    expect(homeEquipmentExample(db)).toBeNull();
    const id = seedAsset(h.handle, "Air handler");
    const peer = seedAsset(h.handle, "AIR   handler");
    const file = newId();
    writeTx(db, tx => {
      tx.insert(attachment).values({
        id: file, kind: "manual", mime: "application/pdf", byteSize: 1, sha256: "f".repeat(64),
        storagePath: "manual.pdf", originalFilename: "manual.pdf", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      tx.insert(attachmentLink).values([
        { id: newId(), attachmentId: file, entityId: id, entityKind: "asset", role: "receipt" },
        { id: newId(), attachmentId: file, entityId: peer, entityKind: "part", role: "manual" },
      ]).run();
    });
    expect(homeEquipmentExample(db)).toBeNull();
    writeTx(db, tx => {
      tx.insert(attachmentLink).values({
        id: newId(), attachmentId: file, entityId: id, entityKind: "asset", role: "manual",
      }).run();
    });
    expect(homeEquipmentExample(db)).toEqual({
      id, label: `Air handler · Ref …${id.slice(-8)}`, source: "manual", hasSchedule: false,
    });
    for (const change of [{ isVirtual: true }, { isVirtual: false, status: "retired" as const }]) {
      writeTx(db, tx => { tx.update(asset).set(change).where(eq(asset.id, id)).run(); });
      expect(homeEquipmentExample(db)).toBeNull();
    }

    writeTx(db, tx => {
      const property = newId();
      const zone = newId();
      tx.insert(location).values([
        { id: property, name: "Home", slug: "home", kind: "property", createdAtMs: 1, updatedAtMs: 1 },
        { id: zone, name: "Annex", slug: "annex", kind: "zone", parentId: property, createdAtMs: 1, updatedAtMs: 1 },
      ]).run();
      tx.update(asset).set({ status: "installed", updatedAtMs: 1, locationId: zone }).where(eq(asset.id, id)).run();
      tx.insert(haDevice).values({ deviceId: peer, name: "Fan", firstSeenMs: 1, lastSeenMs: 1 }).run();
      tx.insert(assetHaLink).values({
        id: newId(), assetId: peer, linkKind: "device", haDeviceId: peer, role: "status",
        linkState: "active", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      tx.insert(system).values({ id: "shared", name: "Air", kind: "ventilation", createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.insert(systemAsset).values({ assetId: id, systemId: "shared" }).run();
    });
    expect(homeEquipmentExample(db)).toEqual({ id, label: "Air handler · Annex", source: "manual", hasSchedule: false });
    expect(homeConnections(db).membership).toEqual({ kind: "single", id: "shared", name: "Air", otherCount: 0 });
    writeTx(db, tx => { tx.update(asset).set({ replacedByAssetId: peer }).where(eq(asset.id, id)).run(); });
    expect(homeEquipmentExample(db)).toEqual({ id: peer, label: "AIR   handler", source: "connections", hasSchedule: false });
    expect(homeConnections(db).membership).toBeNull();
  } finally { teardownHarness(h); }
});

it("uses a current HA identity and only counts this unit's ongoing recurring plans", async () => {
  const h = await setupHarness();
  try {
    const { db } = h.handle;
    const id = seedAsset(h.handle, "Heat pump");
    const other = seedAsset(h.handle, "Air cleaner");
    const registryId = newId();
    const link = newId();
    const plan = newId();
    writeTx(db, tx => {
      tx.insert(haEntity).values({
        registryId, entityId: "sensor.pump", domain: "sensor", firstSeenMs: 1, lastSeenMs: 1,
      }).run();
      tx.insert(assetHaLink).values({
        id: link, assetId: id, linkKind: "entity", haEntityRegistryId: registryId,
        role: "power", linkState: "missing", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      const recurring = {
        title: "Check filter", assignmentMode: "shared", scheduleKind: "interval_from_completion",
        recurrenceJson: '{"v":1,"kind":"interval_from_completion","every":6,"unit":"month"}',
        createdAtMs: 1, updatedAtMs: 1,
      } as const;
      tx.insert(maintenancePlan).values([
        { ...recurring, id: plan, assetId: id, status: "cancelled" },
        { ...recurring, id: newId(), assetId: other, status: "active" },
        { ...recurring, id: newId(), assetId: id, scheduleKind: "one_off", recurrenceJson: '{"v":1,"kind":"one_off"}' },
      ]).run();
    });
    expect(homeEquipmentExample(db)).toBeNull();
    writeTx(db, tx => { tx.update(assetHaLink).set({ linkState: "renamed" }).where(eq(assetHaLink.id, link)).run(); });
    expect(homeEquipmentExample(db)).toEqual({ id, label: "Heat pump", source: "connections", hasSchedule: false });
    for (const status of ["paused", "active"] as const) {
      writeTx(db, tx => { tx.update(maintenancePlan).set({ status }).where(eq(maintenancePlan.id, plan)).run(); });
      expect(homeEquipmentExample(db)?.hasSchedule).toBe(true);
    }
    writeTx(db, tx => { tx.update(haEntity).set({ removedAtMs: 2 }).where(eq(haEntity.registryId, registryId)).run(); });
    expect(homeEquipmentExample(db)).toBeNull();
  } finally { teardownHarness(h); }
});
