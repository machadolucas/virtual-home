import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, assetHaLink, haArea, haDevice, haEntity, idempotencyKey, location, locationMapping } from "@/db/schema";
import { importHaDevices } from "@/server/actions/ha/import";
import { primaryHardwareReading } from "@/server/queries/ha/adoption";
import { adoptionRooms } from "@/server/queries/ha/adoptionRooms";
import { browseRegistry } from "@/server/queries/ha/registry";
import { expectRefusal, makeWorld, seedAsset, teardown, unwrap } from "../features/inventory/actionSetup";

const session = vi.hoisted(() => ({ userId: "" }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/server/auth/session", () => ({
  UnauthorizedError: class extends Error {},
  requireSession: async () => ({ user: { id: session.userId }, session: { id: "session" } }),
  requireFreshSession: async () => ({ user: { id: session.userId }, session: { id: "session" } }),
}));

const reading = {
  platform: "mqtt", domain: "sensor", deviceClass: null, originalClass: "temperature",
  disabledBy: null, hiddenBy: null, ignored: null, category: null,
  liveState: "0", liveRestored: false, liveAtMs: 200,
};

describe("guided equipment evidence", () => {
  it("accepts live physical readings even when zero or off, without inferring any link roles", () => {
    expect(primaryHardwareReading(reading)).toBe(true);
    expect(primaryHardwareReading({ ...reading, domain: "light", originalClass: null, liveState: "off" })).toBe(true);
    expect(primaryHardwareReading({ ...reading, domain: "binary_sensor", deviceClass: "door", liveState: "off" })).toBe(true);
  });

  it.each([
    { liveAtMs: null }, { liveRestored: true }, { liveState: null }, { liveState: " unknown " },
    { liveState: "unavailable" }, { liveState: " " }, { hiddenBy: "user" }, { disabledBy: "integration" },
    { ignored: true }, { category: "diagnostic" }, { category: "config", domain: "switch" },
    { platform: "unifi" }, { platform: "mobile_app" }, { platform: "template" }, { platform: null },
    { domain: "update" }, { domain: "device_tracker" }, { domain: "button" }, { domain: "weather" },
    { deviceClass: "timestamp" }, { deviceClass: "battery" }, { domain: "binary_sensor", deviceClass: "connectivity" },
  ])("excludes %o from the shortcut", patch => {
    expect(primaryHardwareReading({ ...reading, ...patch })).toBe(false);
  });
});

it.each(["ready", "match"] as const)("keeps a %s review tied to the exact destination and replays its saved result", async guided => {
  const world = makeWorld();
  try {
    session.userId = world.user.id;
    const { db } = world.handle;
    const roomId = world.locationId;
    const deviceId = newId();
    const areaId = "test-area";
    const existing = guided === "match" ? seedAsset(world, { name: "Existing unit" }) : null;
    const stamps = { createdAtMs: 1, updatedAtMs: 1 };
    const building = newId(), lower = newId(), upper = newId();
    writeTx(db, tx => {
      tx.insert(location).values([
        { id: building, parentId: world.propertyId, slug: "building", kind: "building", name: "Building", ...stamps },
        { id: lower, parentId: building, slug: "lower", kind: "floor", name: "Lower", ...stamps },
        { id: upper, parentId: building, slug: "upper", kind: "floor", name: "Upper", ...stamps },
      ]).run();
      tx.update(location).set({ kind: "room", parentId: lower }).where(eq(location.id, roomId)).run();
      tx.insert(haArea).values({ areaId, name: "Bench", lastSeenMs: 1 }).run();
      tx.insert(locationMapping).values({ id: newId(), haKind: "area", haId: areaId, locationId: roomId,
        source: "confirmed", ...stamps }).run();
      tx.insert(haDevice).values({ deviceId, areaId, name: "Desk fan", manufacturer: "Example", model: "Fan 1",
        firstSeenMs: 1, lastSeenMs: 1 }).run();
      tx.insert(haEntity).values({ registryId: newId(), deviceId, entityId: "fan.desk", domain: "fan",
        platform: "mqtt", liveState: "on", liveAtMs: 1, firstSeenMs: 1, lastSeenMs: 1 }).run();
      if (existing) tx.update(asset).set({ manufacturer: "Example", modelName: "Fan 1" }).where(eq(asset.id, existing)).run();
    });
    const device = () => browseRegistry(db, { query: "", includeHidden: false }).groups[0]!.areas[0]!.devices[0]!;
    const choice = { guided, deviceId, deviceKey: device().reviewKey, mappedLocationId: roomId,
      ...(existing && { matchChoice: "existing" }) };
    const request = { accountId: world.user.id, category: "other", idempotencyKey: newId(),
      reviewedDestination: adoptionRooms(db)[0]!, devices: [choice] };
    expect(device().adoption).toBe(guided);
    expect(expectRefusal(await importHaDevices({ ...request, useMappedLocation: false }))).toBe("invalid_request");
    for (const patch of [{ mappedLocationId: newId() }, { mappedLocationId: null }, { guided: undefined }]) {
      expect(expectRefusal(await importHaDevices({ ...request, devices: [{ ...choice, ...patch }] }))).toBe("invalid_request");
    }

    // Same device, room ID and area mapping. The location moved to a different floor.
    writeTx(db, tx => tx.update(location).set({ parentId: upper }).where(eq(location.id, roomId)).run());
    expect(device()).toMatchObject({ adoption: guided, reviewKey: choice.deviceKey, suggestedLocationId: roomId });
    expect(expectRefusal(await importHaDevices(request))).toBe("ha_import_destination_changed");
    const fresh = { ...request, reviewedDestination: adoptionRooms(db)[0]! };
    writeTx(db, tx => tx.update(location).set({ modelNodeId: "unresolved-room" }).where(eq(location.id, roomId)).run());
    expect(expectRefusal(await importHaDevices(fresh))).toBe("ha_import_destination_changed");
    expect(db.select().from(asset).all()).toHaveLength(existing ? 1 : 0);
    expect(db.select().from(assetHaLink).all()).toEqual([]);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);

    writeTx(db, tx => tx.update(location).set({ modelNodeId: null }).where(eq(location.id, roomId)).run());
    const saved = unwrap(await importHaDevices(fresh));
    expect(saved).toEqual({ createdCount: existing ? 0 : 1, ...(existing && { linkedCount: 1 }), skipped: [] });
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, upper)).run());
    expect(unwrap(await importHaDevices(fresh))).toEqual(saved);
    expect(expectRefusal(await importHaDevices(request))).toBe("ha_import_request_conflict");
    expect(db.select().from(assetHaLink).all()).toHaveLength(1);
  } finally {
    teardown(world);
  }
});
