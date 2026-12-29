import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, assetHaLink, attachment, attachmentLink, haDevice, haEntity, location, maintenancePlan } from "@/db/schema";
import { homeEquipmentExample } from "@/server/queries/maintenance/homeConnections";
import { seedAsset, setupHarness, teardownHarness } from "./harness";

vi.mock("server-only", () => ({}));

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
    });
    expect(homeEquipmentExample(db)).toEqual({ id, label: "Air handler · Annex", source: "manual", hasSchedule: false });
    writeTx(db, tx => { tx.update(asset).set({ replacedByAssetId: peer }).where(eq(asset.id, id)).run(); });
    expect(homeEquipmentExample(db)).toEqual({ id: peer, label: "AIR   handler", source: "connections", hasSchedule: false });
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
