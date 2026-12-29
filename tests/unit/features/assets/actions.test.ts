/**
 * Integration tests for the equipment action family.
 *
 * The property these protect is the one the whole replacement design exists for: **history stays
 * on the unit that was serviced.** A replacement creates a second row, moves forward-looking
 * references and leaves backward-looking ones alone — so an eleven-year service record survives a
 * swap, and the box currently on the wall does not falsely claim eleven years of maintenance.
 */
import { importHaDevice } from "@/server/actions/ha/import";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";

const mocks = vi.hoisted(() => ({
  userId: { current: null as string | null },
  freshSessionCalls: { current: 0 },
}));

// `server-only` is a build-time guard for the Next bundler; under Vitest its client entry throws.
vi.mock("server-only", () => ({}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: () => undefined,
}));

vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const;
  }
  return {
    UnauthorizedError,
    requireSession: async () => {
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "test-session" } };
    },
    requireFreshSession: async () => {
      mocks.freshSessionCalls.current += 1;
      if (mocks.userId.current === null) throw new UnauthorizedError();
      return { user: { id: mocks.userId.current }, session: { id: "fresh-test-session" } };
    },
  };
});

import { writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { idempotencyKey, SYSTEM_SAVE_RECEIPT_PREFIX } from "@/db/schema/system";
import { EQUIPMENT_CATEGORY_RECEIPT_PREFIX } from "@/server/api/action";
import { runHousekeeping } from "@/worker/jobs/housekeeping";
import { seedUser } from "../../../helpers/db";
import {
  appAlert,
  asset,
  assetConsumable,
  assetHaLink,
  assetPlacement,
  assetReplacement,
  auditLog,
  conditionEpisode,
  conditionRule,
  haArea,
  haDevice,
  haEntity,
  haEntityRename,
  haEntityState,
  haReview,
  householdSetting,
  infraRoute,
  location,
  locationMapping,
  maintenanceOccurrence,
  maintenancePlan,
  modelNode,
  modelRevision,
  part,
  partCompatibility,
  procedure,
  procedureMaterial,
  procedureVersion,
  project,
  projectLink,
  stockTransaction,
  system,
  systemAsset,
  systemLocation,
} from "@/db/schema";
import { defaultEquipmentEntityRole, isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { GET as controls } from "@/app/api/equipment/[assetId]/controls/route";
import { GET as devices } from "@/app/api/equipment/[assetId]/ha-devices/route";
import { GET as readingChoices } from "@/app/api/equipment/[assetId]/ha-entities/route";
import { GET as ruleEntities } from "@/app/api/ha/rule-entities/route";
import { readCanonicalBatteryStates } from "@/server/ha/stateCache";
import { equipmentDeviceChoices, linkTarget } from "@/server/queries/ha/equipmentDevices";
import { connectEquipmentDevice } from "@/server/actions/assets/connectDevice";
import { browseRegistry, listLinkableEntities, readDeviceEntities } from "@/server/queries/ha/registry";
import { missingRepairSource, readRepairChoices } from "@/server/queries/assets/repair";
import { readSupplyMatches, saveSupplyMatches } from "@/server/actions/assets/supplyMatches";
import { supplyMatchCounts } from "@/server/queries/assets/supplyMatches";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { listEquipment } from "@/server/queries/assets/list";
import { readAssetDetail } from "@/server/queries/assets/detail";
import { listTrashEquipment } from "@/server/queries/assets/trash";
import { listPlanTargets } from "@/server/queries/maintenance/targets";
import { replacementChain } from "@/domain/assets";
import { bulkCategorizeEquipment, bulkRemoveEquipment } from "@/server/actions/assets/bulk";
import { permanentlyDeleteEquipment } from "@/server/actions/assets/trash";
import {
  createEquipment,
  replaceEquipment,
  retireEquipment,
  setConsumables,
  updateEquipment,
} from "@/server/actions/assets/equipment";
import {
  linkHaDevice,
  linkHaEntity,
  relinkHa,
  reviewPowerReadings,
  reconnectPowerReadings,
  setHaLinkState,
  unlinkHa,
} from "@/server/actions/assets/haLinks";
import { addSystemMembers, deleteSystem, upsertSystem } from "@/server/actions/assets/systems";
import {
  expectRefusal,
  makeWorld,
  seedAsset,
  seedPart,
  teardown,
  unwrap,
  type World,
} from "../inventory/actionSetup";

let world: World;

beforeEach(() => {
  world = makeWorld();
  mocks.userId.current = world.user.id;
  mocks.freshSessionCalls.current = 0;
});

afterEach(() => {
  mocks.userId.current = null;
  teardown(world);
});

let haSeq = 0;

/**
 * A cached HA device with one battery entity, as the registry sync would have left it.
 *
 * The entity id and the integration `unique_id` are made unique per call, because the real schema
 * enforces both — a fixture that collided would be testing the fixture rather than the action.
 */
function seedHaDevice(options: { entryType?: string | null } = {}): {
  deviceId: string;
  registryId: string;
  entityId: string;
} {
  haSeq += 1;
  const deviceId = newId();
  const registryId = newId();
  const entityId = `sensor.device_${haSeq}_battery`;
  const at = nowMs();
  writeTx(world.handle.db, (tx) => {
    tx.insert(haDevice)
      .values({
        deviceId,
        name: "MYGGBETT door sensor",
        manufacturer: "IKEA",
        model: "MYGGBETT",
        entryType: options.entryType ?? null,
        firstSeenMs: at,
        lastSeenMs: at,
      })
      .run();
    tx.insert(haEntity)
      .values({
        registryId,
        entityId,
        uniqueId: `00:12:4b:00:1c:aa-${haSeq}-1`,
        platform: "zha",
        deviceId,
        domain: "sensor",
        deviceClass: "battery",
        unitOfMeasurement: "%",
        firstSeenMs: at,
        lastSeenMs: at,
      })
      .run();
  });
  return { deviceId, registryId, entityId };
}

describe("createEquipment", () => {
  it("creates a unit with its consumables", async () => {
    const partId = seedPart(world, { name: "AAA battery" });
    const { assetId } = unwrap(
      await createEquipment({
        name: "Hallway smoke alarm",
        category: "safety",
        locationId: world.locationId,
        consumables: [{ partId, role: "battery", qtyMilli: 2000 }],
      }),
    );
    const row = world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get();
    expect(row?.name).toBe("Hallway smoke alarm");
    expect(row?.status).toBe("installed");
    const consumables = world.handle.db
      .select()
      .from(assetConsumable)
      .where(eq(assetConsumable.assetId, assetId))
      .all();
    expect(consumables).toHaveLength(1);
    expect(consumables[0]?.qtyMilli).toBe(2000);
  });

  it("refuses a software unit with a room", async () => {
    expect(
      expectRefusal(
        await createEquipment({
          name: "Zigbee bridge integration",
          category: "software",
          isVirtual: true,
          locationId: world.locationId,
        }),
      ),
    ).toBe("virtual_asset_has_location");
  });

  it("refuses to create a unit that is already out of service", async () => {
    expect(
      expectRefusal(
        await createEquipment({ name: "Old boiler", category: "hvac", status: "retired" }),
      ),
    ).toBe("status_not_creatable");
  });

  it("links Home Assistant entities given at creation time", async () => {
    const { deviceId, registryId } = seedHaDevice();
    const { assetId } = unwrap(
      await createEquipment({
        name: "Front door sensor",
        category: "safety",
        locationId: world.locationId,
        haDeviceId: deviceId,
        haEntityLinks: [{ registryId, role: "battery_level" }],
      }),
    );
    const links = world.handle.db
      .select()
      .from(assetHaLink)
      .where(eq(assetHaLink.assetId, assetId))
      .all();
    expect(links).toHaveLength(2);
    // The snapshots are captured at link time, which is what makes a later relink possible.
    const entityLink = links.find((link) => link.linkKind === "entity");
    expect(entityLink?.uniqueIdSnapshot).toMatch(/^00:12:4b:00:1c:aa-\d+-1$/);
    expect(entityLink?.platformSnapshot).toBe("zha");
  });
});

describe("equipment supplies", () => {
  it("preserves each pair’s ID and omitted note, clears explicit null and never transfers a note by position", async () => {
    const assetId = seedAsset(world);
    const partId = seedPart(world);
    const filter = { partId, role: "filter", qtyMilli: 1000 };
    const other = { partId, role: "other", qtyMilli: 1000 };
    const read = () => world.handle.db.select().from(assetConsumable).where(eq(assetConsumable.assetId, assetId)).all();
    unwrap(await setConsumables({ assetId, consumables: [
      { ...filter, notes: "Intake" }, { ...other, notes: "Exhaust" },
    ] }));
    const initial = read();
    unwrap(await setConsumables({ assetId, consumables: [
      { ...other, notes: null }, { ...filter, qtyMilli: 2000 },
    ] }));
    expect(read()).toEqual(expect.arrayContaining([
      { ...initial.find(row => row.role === "filter"), notes: "Intake", qtyMilli: 2000 },
      { ...initial.find(row => row.role === "other"), notes: null },
    ]));
    unwrap(await setConsumables({ assetId, consumables: [{ ...filter, role: "seal" }] }));
    expect(read()).toMatchObject([{ partId, role: "seal", notes: null }]);
  });

  it("adds a supply from a current fit and refuses changed records without altering compatibility", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world, { name: "Synthetic ventilator" });
    const partId = seedPart(world, { name: "Outlet cartridge" });
    const fitId = newId();
    writeTx(db, tx => tx.insert(partCompatibility).values({ id: fitId, assetId, partId, confidence: "likely" }).run());
    const fromFit = { fitId, unitName: "Synthetic ventilator", partName: "Outlet cartridge", partId };
    const first = { assetId, fromFit, expectedConsumables: [], consumables: [{ partId, role: "filter", qtyMilli: 2000 }] };
    expect(expectRefusal(await setConsumables({ ...first, fromFit: { ...fromFit, fitId: newId() } }))).toBe("equipment_fit_changed");
    unwrap(await setConsumables(first));
    expect(db.select().from(partCompatibility).where(eq(partCompatibility.id, fitId)).get()?.confidence).toBe("likely");
    writeTx(db, tx => tx.update(asset).set({ name: "Different unit" }).where(eq(asset.id, assetId)).run());
    expect(expectRefusal(await setConsumables({ assetId, fromFit, consumables: [] }))).toBe("equipment_fit_changed");
    expect(db.select().from(assetConsumable).where(eq(assetConsumable.assetId, assetId)).get()?.qtyMilli).toBe(2000);
  });

  it("guards stale changes and account switches while accepting identical retries without a second write", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world);
    const line = { partId: seedPart(world), role: "filter", qtyMilli: 1000, notes: "Original" };
    const first = { assetId, accountId: world.user.id, expectedConsumables: [], consumables: [line] };
    const result = unwrap(await setConsumables(first));
    expect(unwrap(await setConsumables(first))).toEqual(result);
    expect(db.select().from(auditLog).where(eq(auditLog.entityId, assetId)).all()).toHaveLength(1);
    expect(expectRefusal(await setConsumables({ ...first, accountId: newId() }))).toBe("equipment_account_changed");
    const changed = { ...line, notes: "Updated" };
    const next = unwrap(await setConsumables({ assetId, consumables: [changed] }));
    expect(next.updatedAtMs).toBeGreaterThan(result.updatedAtMs);
    expect(await setConsumables({ assetId, expectedConsumables: [line], consumables: [] })).toMatchObject({
      ok: false, error: "equipment_consumables_changed", details: { current: [changed] },
    });
    expect(expectRefusal(await setConsumables(first))).toBe("equipment_consumables_changed");
    expect(db.select().from(assetConsumable).where(eq(assetConsumable.assetId, assetId)).all()).toMatchObject([changed]);
    expect(expectRefusal(await setConsumables({ assetId: newId(), consumables: [] }))).toBe("not_found");
  });

  it("validates the whole list on both creation and edit using tracking mode and the reviewed unit", async () => {
    const assetId = seedAsset(world);
    const line = { partId: seedPart(world, { trackingMode: "discrete", unit: "m" }), role: "belt", qtyMilli: 1000 };
    const measured = { partId: seedPart(world, { trackingMode: "measured", unit: "pcs" }), role: "other", qtyMilli: 250 };
    unwrap(await setConsumables({ assetId, consumables: [measured] }));
    for (const [consumables, code] of [
      [[line, line], "duplicate_consumable"],
      [[{ ...line, qtyMilli: 500 }], "qty_not_whole_unit"],
      [[{ ...line, expectedUnit: "pcs" }], "consumable_unit_changed"],
      [[{ ...line, partId: newId() }], "consumable_unavailable"],
    ] as const) {
      expect(expectRefusal(await createEquipment({ name: "Fixture", category: "appliance", consumables }))).toBe(code);
      expect(expectRefusal(await setConsumables({ assetId, consumables }))).toBe(code);
    }
    expect(world.handle.db.select().from(asset).all()).toHaveLength(1);
    expect(world.handle.db.select().from(assetConsumable).all()).toMatchObject([measured]);
  });

  it("keeps historical fractions and archived supplies while editing another line, and permits removal", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world);
    const archived = { partId: seedPart(world), role: "filter", qtyMilli: 1000, notes: "  Legacy note  " } as const;
    const fraction = { partId: seedPart(world), role: "other", qtyMilli: 500, notes: null } as const;
    const expectedConsumables = [fraction, archived];
    writeTx(db, tx => {
      tx.insert(assetConsumable).values(expectedConsumables.map(line => ({ ...line, id: newId(), assetId }))).run();
      tx.update(part).set({ archivedAtMs: nowMs() }).where(eq(part.id, archived.partId)).run();
    });
    const extra = { partId: seedPart(world), role: "bag", qtyMilli: 1000 };
    const kept = { partId: archived.partId, role: archived.role, qtyMilli: archived.qtyMilli };
    unwrap(await setConsumables({ assetId, expectedConsumables, consumables: [kept, fraction, extra] }));
    expect(db.select().from(assetConsumable).where(eq(assetConsumable.partId, archived.partId)).get()).toMatchObject(archived);
    expect(expectRefusal(await setConsumables({ assetId, consumables: [{ ...kept, qtyMilli: 2000 }] })))
      .toBe("consumable_unavailable");
    unwrap(await setConsumables({ assetId, consumables: [extra] }));
    expect(db.select().from(assetConsumable).all()).toMatchObject([extra]);
    expect(expectRefusal(await setConsumables({ assetId, consumables: [kept] }))).toBe("consumable_unavailable");
  });
});

describe("updateEquipment", () => {
  const initialDetails = {
    productCode: null, parentAssetId: null, purchasePriceCents: null, currency: "EUR",
    warrantyUntil: null, expectedLifeYears: null,
  };

  it("preserves newer equipment details on a parked note edit and merges independent corrections", async () => {
    const form = { name: "Vent fan", category: "hvac" };
    const { assetId } = unwrap(await createEquipment(form));
    const edit = { ...form, assetId, expectedAccountId: world.user.id, expectedDetails: initialDetails };
    const changed = {
      productCode: "Fan-X5", parentAssetId: seedAsset(world), purchasePriceCents: 5000,
      currency: "USD", warrantyUntil: "2030-12-01", expectedLifeYears: 10,
    };
    const read = () => world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get();
    unwrap(await updateEquipment({ ...edit, ...changed }));
    unwrap(await updateEquipment({ ...edit, notes: "Inspect annually" }));
    expect(read()).toMatchObject({ ...changed, notes: "Inspect annually" });

    const next = { ...edit, expectedDetails: changed, expectedNotes: "Inspect annually" };
    unwrap(await updateEquipment({ ...next, productCode: "Fan-X6" }));
    const other = { ...next, parentAssetId: null, warrantyUntil: null, expectedLifeYears: 0 };
    unwrap(await updateEquipment(other));
    unwrap(await updateEquipment(other));
    expect(read()).toMatchObject({ ...changed, productCode: "Fan-X6", parentAssetId: null,
      warrantyUntil: null, expectedLifeYears: 0, notes: "Inspect annually" });
  });

  it("returns current equipment details on a conflicting change and applies no part of the parked form", async () => {
    const form = { name: "Vent fan", category: "hvac" };
    const { assetId } = unwrap(await createEquipment(form));
    const edit = { ...form, assetId, expectedDetails: initialDetails };
    const current = {
      productCode: "Fan-X5", parentAssetId: seedAsset(world), purchasePriceCents: 5000,
      currency: "USD", warrantyUntil: "2030-12-01", expectedLifeYears: 10,
    };
    unwrap(await updateEquipment({ ...edit, ...current }));
    const read = () => world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get();
    const original = read();
    const changes = [
      { productCode: "Fan-X6" }, { parentAssetId: seedAsset(world) },
      { warrantyUntil: "2031-02-01" }, { expectedLifeYears: 12 },
      { purchasePriceCents: 5000, currency: "EUR" }, { purchasePriceCents: 0, currency: "USD" },
    ];
    for (const change of changes) {
      expect(await updateEquipment({ ...edit, ...change, name: "Do not save" })).toMatchObject({
        ok: false, error: "equipment_details_changed", details: current,
      });
    }
    // A changed amount must not be interpreted in a newer currency, or vice versa.
    expect(expectRefusal(await updateEquipment({
      ...edit, expectedDetails: { ...current, purchasePriceCents: 4000 }, purchasePriceCents: 4000, currency: "GBP",
    }))).toBe("equipment_details_changed");
    expect(expectRefusal(await updateEquipment({
      ...edit, expectedDetails: { ...current, currency: "EUR" }, purchasePriceCents: 6000, currency: "EUR",
    }))).toBe("equipment_details_changed");
    expect(read()).toEqual(original);
    const reviewed = { ...edit, expectedDetails: current, purchasePriceCents: 0, currency: "EUR" };
    unwrap(await updateEquipment(reviewed));
    unwrap(await updateEquipment(reviewed));
    expect(read()).toMatchObject({ ...current, purchasePriceCents: 0, currency: "EUR" });
  });

  it("checks account and paired price edits without changing older full-record requests", async () => {
    const form = { name: "Vent fan", category: "hvac" };
    const { assetId } = unwrap(await createEquipment(form));
    const edit = { ...form, assetId, expectedDetails: initialDetails };
    expect(expectRefusal(await updateEquipment({ ...edit, expectedAccountId: newId(), productCode: "X" })))
      .toBe("equipment_account_changed");
    for (const change of [{ purchasePriceCents: 42 }, { currency: "USD" }]) {
      expect(expectRefusal(await updateEquipment({ ...edit, ...change }))).toBe("invalid_request");
    }
    const read = () => world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get();
    expect(read()).toMatchObject(initialDetails);
    unwrap(await updateEquipment({ ...form, assetId, purchasePriceCents: 42, expectedLifeYears: 4 }));
    expect(read()).toMatchObject({ ...initialDetails, purchasePriceCents: 42, expectedLifeYears: 4 });
    unwrap(await updateEquipment({ ...form, assetId }));
    expect(read()).toMatchObject(initialDetails);
  });

  it("keeps background renames on untouched forms, and breaking the name link requires a deliberate edit", async () => {
    const { deviceId } = seedHaDevice();
    const expectedName = "MYGGBETT door sensor";
    const { assetId } = unwrap(await importHaDevice({ deviceId, name: expectedName, category: "safety",
      locationId: world.locationId, entities: [] }));
    const db = world.handle.db;
    const link = () => db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).get();
    expect(link()?.importedDeviceName).toBe(expectedName);
    writeTx(db, tx => {
      tx.update(asset).set({ name: "Office contact" }).where(eq(asset.id, assetId)).run();
      tx.update(assetHaLink).set({ importedDeviceName: "Office contact" }).where(eq(assetHaLink.assetId, assetId)).run();
    });
    const draft = { assetId, name: expectedName, expectedName, category: "safety", locationId: world.locationId, notes: "Serviced" };
    unwrap(await updateEquipment(draft));
    expect(db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({ name: "Office contact", notes: "Serviced" });
    expect(link()?.importedDeviceName).toBe("Office contact");
    expect(await updateEquipment({ ...draft, name: "Local title" })).toMatchObject({ ok: false, error: "equipment_name_changed" });
    unwrap(await updateEquipment({ ...draft, name: "Local title", expectedName: "Office contact" }));
    expect(link()).toMatchObject({ importedDeviceName: null, haDeviceId: deviceId, linkState: "active" });
  });

  it("refuses to make a unit its own parent", async () => {
    const assetId = seedAsset(world);
    expect(
      expectRefusal(
        await updateEquipment({
          assetId,
          name: "Ilmanvaihtokone",
          category: "hvac",
          parentAssetId: assetId,
        }),
      ),
    ).toBe("self_parent");
  });

  it("records the change in the audit trail without moving anything else", async () => {
    const assetId = seedAsset(world);
    unwrap(
      await updateEquipment({
        assetId,
        name: "Parmair MAC 120",
        category: "hvac",
        locationId: world.locationId,
      }),
    );
    expect(
      world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()?.name,
    ).toBe("Parmair MAC 120");
  });

  it("puts a planned unit into service once, without inventing an installation date", async () => {
    const form = { name: "Fixture appliance", category: "appliance", locationId: world.locationId } as const;
    const { assetId } = unwrap(await createEquipment({ ...form, status: "planned" }));
    const eligible = () => listPlanTargets(world.handle.db).some(option => option.value === `asset:${assetId}`);
    expect(eligible()).toBe(false);
    unwrap(await updateEquipment({ ...form, assetId, notes: "Awaiting installation" }));
    expect(eligible()).toBe(false);
    const commission = { ...form, assetId, expectedStatus: "planned", status: "installed" };
    const first = unwrap(await updateEquipment(commission));
    const reopened = unwrap(await updateEquipment(commission));
    expect(reopened.updatedAtMs).toBeGreaterThan(first.updatedAtMs);
    expect(eligible()).toBe(true);
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({
      status: "installed", installedOn: null, installedOnPrecision: null, locationId: world.locationId, updatedAtMs: reopened.updatedAtMs,
    });
  });

  it("keeps a failed location choice recoverable on both create and edit", async () => {
    const form = { name: "Fixture appliance", category: "appliance", idempotencyKey: newId() } as const;
    expect(await createEquipment({ ...form, locationId: "departed-room" })).toMatchObject({ ok: false, error: "equipment_location_unavailable" });
    const { assetId } = unwrap(await createEquipment({ ...form, locationId: world.locationId }));
    expect(await updateEquipment({ assetId, name: "Unconfirmed edit", category: "appliance", locationId: "departed-room" })).toMatchObject({
      ok: false, error: "equipment_location_unavailable",
    });
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({
      name: form.name, locationId: world.locationId,
    });
  });

  it("keeps a newer directory override or return to the House room during an unrelated edit", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world, { locationId: null });
    placeSensor(assetId);
    writeTx(db, tx => tx.insert(location).values({
      id: "workshop", kind: "room", name: "Workshop", slug: "workshop", parentId: world.propertyId,
      modelRevisionId: "rev", modelNodeId: "room", createdAtMs: 1, updatedAtMs: 1,
    }).run());
    const originalPlacement = db.select().from(assetPlacement).all();
    const form = { assetId, name: "Sensor", category: "other", isVirtual: false };
    const fromHouse = { locationId: null, isVirtual: false };
    const override = { locationId: world.locationId, isVirtual: false };
    const read = () => db.select().from(asset).where(eq(asset.id, assetId)).get();
    unwrap(await updateEquipment({ ...form, ...override }));
    unwrap(await updateEquipment({ ...form, ...fromHouse, expectedLocation: fromHouse, notes: "First" }));
    expect(read()).toMatchObject({ ...override, notes: "First" });
    unwrap(await updateEquipment({ ...form, ...fromHouse, expectedLocation: override }));
    unwrap(await updateEquipment({ ...form, ...override, expectedLocation: override, notes: "Second" }));
    expect(read()).toMatchObject({ ...fromHouse, notes: "Second" });
    const options = { nowMs: nowMs(), batteryThresholdPct: 20, batteryStaleHours: 24 };
    expect(listEquipment(db, options).groups[0]?.rows[0]).toMatchObject({ locationId: "workshop", mappedKind: "room" });
    expect(db.select().from(assetPlacement).all()).toEqual(originalPlacement);
  });

  it("refuses competing moves, accepts the same destination and allows a reviewed choice", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world);
    const form = { assetId, name: "Sensor", category: "other", isVirtual: false };
    const original = { locationId: world.locationId, isVirtual: false };
    const elsewhere = { locationId: world.propertyId, isVirtual: false };
    unwrap(await updateEquipment({ ...form, ...elsewhere, expectedLocation: original }));
    const draft = { ...form, locationId: null, expectedLocation: original, notes: "My notes" };
    const before = db.select().from(asset).all();
    expect(await updateEquipment(draft)).toMatchObject({
      ok: false, error: "equipment_location_changed", details: elsewhere,
    });
    expect(db.select().from(asset).all()).toEqual(before);
    unwrap(await updateEquipment({ ...draft, ...elsewhere }));
    expect(db.select().from(asset).get()).toMatchObject({ ...elsewhere, notes: draft.notes });
    unwrap(await updateEquipment({ ...draft, expectedLocation: elsewhere }));
    expect(db.select().from(asset).get()).toMatchObject({ locationId: null, isVirtual: false, notes: draft.notes });
  });

  it("keeps location and software together even when both versions have an empty location", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world, { locationId: null });
    const physical = { locationId: null, isVirtual: false };
    const software = { locationId: null, isVirtual: true };
    const draft = { assetId, name: "Controller", category: "other", ...physical, expectedLocation: physical };
    unwrap(await updateEquipment({ ...draft, ...software }));
    unwrap(await updateEquipment({ ...draft, notes: "Controller details" }));
    expect(db.select().from(asset).get()).toMatchObject({ ...software, notes: "Controller details" });
    expect(await updateEquipment({ ...draft, locationId: world.locationId })).toMatchObject({
      ok: false, error: "equipment_location_changed", details: software,
    });
    expect(expectRefusal(await updateEquipment({ ...draft, ...software, expectedLocation: software, locationId: world.locationId })))
      .toBe("virtual_asset_has_location");
    expect(expectRefusal(await updateEquipment({ ...draft, expectedLocation: { locationId: null } }))).toBe("invalid_request");
    unwrap(await updateEquipment({ ...draft, expectedLocation: software, locationId: world.locationId }));
    unwrap(await updateEquipment({ ...draft, ...software, expectedLocation: software }));
    expect(db.select().from(asset).get()).toMatchObject({ locationId: world.locationId, isVirtual: false });
  });

  it("preserves a retirement during an ordinary edit and refuses an obsolete status change", async () => {
    const assetId = seedAsset(world);
    const form = { assetId, name: "Fixture appliance", category: "appliance" } as const;
    unwrap(await retireEquipment({ assetId, status: "retired", removedOn: "2026-09-02", notes: "Unit removed from service" }));
    expect(await updateEquipment({ ...form, status: "installed", expectedStatus: "planned" })).toMatchObject({
      ok: false, error: "equipment_status_changed", details: { status: "retired" },
    });
    expect(await updateEquipment({ ...form, status: "installed" })).toMatchObject({ ok: false, error: "equipment_status_changed" });
    unwrap(await updateEquipment({ ...form, modelName: "Fixture model", expectedNotes: null, expectedStatus: "installed" }));
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({
      status: "retired", removedOn: "2026-09-02", notes: "Unit removed from service", modelName: "Fixture model",
    });
    const edit = { ...form, modelName: "Fixture model", notes: "Manual filed", expectedNotes: null };
    expect(await updateEquipment(edit)).toMatchObject({
      ok: false, error: "equipment_notes_changed", details: { notes: "Unit removed from service" },
    });
    unwrap(await updateEquipment({ ...edit, expectedNotes: "Unit removed from service", notes: "Unit removed from service. Manual filed." }));
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()?.notes).toBe("Unit removed from service. Manual filed.");
  });

  it("preserves a newer installation date on an unrelated guarded edit", async () => {
    const original = { installedOn: "2021-06-15", installedOnPrecision: "month" as const };
    const latest = { installedOn: "2024-02-29", installedOnPrecision: "exact" as const };
    const { assetId } = unwrap(await createEquipment({ name: "Heat pump", category: "hvac", ...original }));
    unwrap(await updateEquipment({ assetId, name: "Heat pump", category: "hvac", ...latest }));
    unwrap(await updateEquipment({
      assetId, name: "Downstairs heat pump", category: "hvac", expectedInstallationDate: original,
    }));
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({
      name: "Downstairs heat pump",
      ...latest,
    });
  });

  it("refuses a stale explicit clear and accepts it after checking the newer date", async () => {
    const original = { installedOn: "2021-06-15", installedOnPrecision: null };
    const latest = { installedOn: "2024-02-29", installedOnPrecision: "exact" as const };
    const cleared = { installedOn: null, installedOnPrecision: null };
    const { assetId } = unwrap(await createEquipment({ name: "Heat pump", category: "hvac", ...original }));
    unwrap(await updateEquipment({ assetId, name: "Heat pump", category: "hvac", ...latest }));
    const change = { assetId, name: "Downstairs heat pump", category: "hvac" as const, ...cleared };
    expect(await updateEquipment({ ...change, expectedInstallationDate: original })).toMatchObject({
      ok: false,
      error: "installation_date_changed",
      details: latest,
    });
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({
      name: "Heat pump",
      ...latest,
    });
    unwrap(await updateEquipment({ ...change, expectedInstallationDate: latest }));
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()).toMatchObject({
      name: "Downstairs heat pump",
      ...cleared,
    });
  });
});

describe("replaceEquipment", () => {
  const product = { manufacturer: "Example", modelName: "Air-2", productCode: "AIR-2B" };
  const unknown = { manufacturer: null, modelName: null, productCode: null, expectedLifeYears: null };
  it.each([
    { scenario: "blank", newAsset: { productDetails: "as_entered", manufacturer: "", modelName: null }, expected: unknown },
    { scenario: "partial", newAsset: { productDetails: "as_entered", modelName: " Air-3 " },
      expected: { ...unknown, modelName: "Air-3" } },
    { scenario: "reused", newAsset: { productDetails: "as_entered", ...product }, expected: { ...unknown, ...product } },
    { scenario: "legacy", newAsset: { manufacturer: null, modelName: null }, expected: { ...product, expectedLifeYears: 12 } },
  ])("saves $scenario product details on a new unit exactly once", async ({ newAsset, expected }) => {
    const { db } = world.handle;
    const oldAssetId = seedAsset(world);
    const old = writeTx(db, tx => tx.update(asset).set({ ...product, serialNumber: "FIRST", expectedLifeYears: 12 })
      .where(eq(asset.id, oldAssetId)).returning().get());
    const input = {
      oldAssetId, replacedOn: "2026-09-01", reason: "failure", newAsset, idempotencyKey: newId(),
      review: { accountId: world.user.id, oldUpdatedAtMs: old.updatedAtMs, spare: null },
    };
    const result = unwrap(await replaceEquipment(input));
    expect(unwrap(await replaceEquipment(input))).toEqual(result);
    expect(db.select().from(asset).where(eq(asset.id, result.newAssetId)).get()).toMatchObject({
      ...expected, serialNumber: null, replacesAssetId: oldAssetId,
    });
    expect(db.select().from(assetReplacement).all()).toHaveLength(1);
  });

  it("binds a spare selection to the account and both reviewed equipment versions", async () => {
    const { db } = world.handle;
    const oldAssetId = seedAsset(world);
    const existingAssetId = seedAsset(world, { status: "planned" });
    const version = (id: string) => db.select().from(asset).where(eq(asset.id, id)).get()!.updatedAtMs;
    const review = { accountId: world.user.id, oldUpdatedAtMs: version(oldAssetId),
      spare: { id: existingAssetId, updatedAtMs: version(existingAssetId) } };
    const input = { oldAssetId, existingAssetId, replacedOn: "2026-09-01", reason: "failure" } as const;
    const submit = (changes: Partial<typeof review>) => replaceEquipment({ ...input, review: { ...review, ...changes } });
    expect(expectRefusal(await submit({ accountId: "another" }))).toBe("account_changed");
    expect(expectRefusal(await submit({ oldUpdatedAtMs: 1 }))).toBe("replacement_changed");
    expect(expectRefusal(await submit({ spare: { ...review.spare, id: "another" } }))).toBe("invalid_request");
    writeTx(db, tx => tx.update(asset).set({ name: "Moved spare", updatedAtMs: review.spare.updatedAtMs + 1 })
      .where(eq(asset.id, existingAssetId)).run());
    expect(expectRefusal(await submit({}))).toBe("replacement_changed");
    expect(db.select().from(assetReplacement).all()).toHaveLength(0);
    expect(unwrap(await submit({ spare: { ...review.spare, updatedAtMs: version(existingAssetId) } })).newAssetId).toBe(existingAssetId);
  });

  it("creates a new unit, links the chain, and leaves the old record intact", async () => {
    const oldId = seedAsset(world, { name: "Old air handling unit" });
    const result = unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "end_of_life",
        newAsset: { name: "New air handling unit" },
      }),
    );

    const oldRow = world.handle.db.select().from(asset).where(eq(asset.id, oldId)).get();
    const newRow = world.handle.db
      .select()
      .from(asset)
      .where(eq(asset.id, result.newAssetId))
      .get();

    expect(oldRow?.status).toBe("removed");
    expect(oldRow?.removedOn).toBe("2026-09-01");
    expect(oldRow?.replacedByAssetId).toBe(result.newAssetId);
    expect(newRow?.replacesAssetId).toBe(oldId);
    expect(newRow?.installedOn).toBe("2026-09-01");
    expect(replacementChain(world.handle.db, result.newAssetId)).toEqual([
      oldId,
      result.newAssetId,
    ]);

    const swap = world.handle.db
      .select()
      .from(assetReplacement)
      .where(eq(assetReplacement.oldAssetId, oldId))
      .get();
    expect(swap?.reason).toBe("end_of_life");
  });

  it("moves active plans forward and clones the consumables when asked", async () => {
    const partId = seedPart(world, { name: "Filter" });
    const oldId = seedAsset(world);
    unwrap(await setConsumables({ assetId: oldId, consumables: [{ partId, role: "filter", qtyMilli: 2000 }] }));
    writeTx(world.handle.db, (tx) => {
      tx.insert(maintenancePlan)
        .values({
          id: newId(),
          title: "Change the filter",
          assetId: oldId,
          scheduleKind: "interval_from_completion",
          recurrenceJson: '{"v":1,"kind":"interval_from_completion","every":6,"unit":"month"}',
          assignmentMode: "shared",
          status: "active",
          createdAtMs: nowMs(),
          updatedAtMs: nowMs(),
        })
        .run();
    });

    const result = unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "failure",
        cloneConsumables: true,
        newAsset: { name: "Replacement unit" },
      }),
    );

    expect(result.repointedPlanIds).toHaveLength(1);
    expect(
      world.handle.db
        .select()
        .from(maintenancePlan)
        .where(eq(maintenancePlan.assetId, result.newAssetId))
        .all(),
    ).toHaveLength(1);
    expect(
      world.handle.db
        .select()
        .from(assetConsumable)
        .where(eq(assetConsumable.assetId, result.newAssetId))
        .all(),
    ).toHaveLength(1);
  });

  it("retires the old links and raises an alert when they are not cloned", async () => {
    const { registryId } = seedHaDevice();
    const oldId = seedAsset(world);
    unwrap(await linkHaEntity({ assetId: oldId, registryId, role: "battery_level" }));

    const result = unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "failure",
        cloneHaLinks: false,
        newAsset: { name: "Replacement unit" },
      }),
    );

    expect(result.retiredLinkIds).toHaveLength(1);
    expect(result.clonedLinkIds).toEqual([]);
    expect(
      world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, oldId)).get()
        ?.linkState,
    ).toBe("replaced");
    // The household is told the new unit needs linking, rather than left with a silent gap.
    const alerts = world.handle.db
      .select()
      .from(appAlert)
      .where(eq(appAlert.kind, "ha_link_missing"))
      .all();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.entityId).toBe(result.newAssetId);
  });

  it("clones the links when the same physical sensor stayed", async () => {
    const { registryId } = seedHaDevice();
    const oldId = seedAsset(world);
    unwrap(await linkHaEntity({ assetId: oldId, registryId, role: "battery_level" }));

    const result = unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "upgrade",
        cloneHaLinks: true,
        newAsset: { name: "Replacement unit" },
      }),
    );
    expect(result.clonedLinkIds).toHaveLength(1);
    expect(
      world.handle.db
        .select()
        .from(assetHaLink)
        .where(
          and(eq(assetHaLink.assetId, result.newAssetId), eq(assetHaLink.linkState, "active")),
        )
        .all(),
    ).toHaveLength(1);
  });

  it("can install an existing spare instead of creating a new row", async () => {
    const oldId = seedAsset(world, { name: "Failed pump" });
    const spareId = seedAsset(world, { name: "Spare pump", status: "planned" });
    const result = unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "failure",
        existingAssetId: spareId,
      }),
    );
    expect(result.newAssetId).toBe(spareId);
    expect(
      world.handle.db.select().from(asset).where(eq(asset.id, spareId)).get()?.status,
    ).toBe("installed");
  });

  it("refuses to replace the same unit twice", async () => {
    const oldId = seedAsset(world);
    unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "failure",
        newAsset: { name: "First replacement" },
      }),
    );
    expect(
      expectRefusal(
        await replaceEquipment({
          oldAssetId: oldId,
          replacedOn: "2026-09-02",
          reason: "failure",
          newAsset: { name: "Second replacement" },
        }),
      ),
    ).toBe("already_replaced");
  });

  it("refuses both a new unit and an existing spare at once", async () => {
    const oldId = seedAsset(world);
    const spareId = seedAsset(world, { name: "Spare", status: "planned" });
    expect(
      expectRefusal(
        await replaceEquipment({
          oldAssetId: oldId,
          replacedOn: "2026-09-01",
          reason: "failure",
          existingAssetId: spareId,
          newAsset: { name: "Also new" },
        }),
      ),
    ).toBe("invalid_request");
  });
});

describe("legacy Home Assistant renames", () => {
  it("keeps a renamed battery linked, never shows a reused address and retires it with the unit", async () => {
    const { registryId, entityId } = seedHaDevice();
    const other = seedHaDevice();
    const assetId = seedAsset(world);
    const db = world.handle.db;
    const at = nowMs();
    const options = { nowMs: at, today: "2026-09-05", batteryThresholdPct: 20, batteryStaleHours: 24 };
    unwrap(await linkHaEntity({ assetId, registryId, role: "battery_level" }));
    writeTx(db, tx => {
      tx.update(assetHaLink).set({ linkState: "renamed" }).where(eq(assetHaLink.assetId, assetId)).run();
      tx.insert(haEntityState).values({ registryId: other.registryId, entityId, state: "77",
        lastUpdatedMs: at, lastChangedMs: at, observedAtMs: at }).run();
    });
    const row = () => listEquipment(db, options).groups.flatMap(group => group.rows).find(item => item.id === assetId);
    expect(row()).toMatchObject({ linkState: "active", battery: { label: "Battery unknown" } });
    expect(readAssetDetail(db, assetId, options)?.battery?.label).toBe("Battery unknown");
    writeTx(db, tx => tx.update(haEntityState).set({ registryId, state: "63" }).where(eq(haEntityState.entityId, entityId)).run());
    expect(row()?.battery).toMatchObject({ state: "value", percent: 63 });
    expect(readAssetDetail(db, assetId, options)?.battery).toMatchObject({ state: "value", percent: 63 });
    unwrap(await retireEquipment({ assetId, status: "removed", removedOn: "2026-09-05" }));
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).get()?.linkState).toBe("retired");
  });
});

describe("retireEquipment", () => {
  it.each(["single", "bulk"])("closes only this unit's missing connection alerts for %s retirement", async mode => {
    const { db } = world.handle;
    const assetId = seedAsset(world);
    const { registryId } = seedHaDevice();
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "status" }));
    writeTx(db, tx => {
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run();
      for (const [table, id, key] of [
        ["asset_ha_link", linkId, `ha_link_missing:${linkId}`],
        ["asset", assetId, `ha_link_missing:asset:${assetId}`],
        ["asset_ha_link", "another", "ha_link_missing:another"],
      ] as const) {
        tx.insert(appAlert).values({ id: newId(), kind: "ha_link_missing", severity: "warning", title: "Missing",
          entityTable: table, entityId: id, dedupeKey: key, firstSeenAtMs: 42, lastSeenAtMs: 42 }).run();
      }
    });
    if (mode === "bulk") unwrap(await bulkRemoveEquipment({ assetIds: [assetId], idempotencyKey: "retire-missing-link" }));
    else unwrap(await retireEquipment({ assetId, status: "retired", removedOn: "2026-09-05" }));
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.id, linkId)).get()?.linkState).toBe("retired");
    const open = db.select().from(appAlert).all().filter(row => row.resolvedAtMs === null);
    expect(open.map(row => row.entityId)).toEqual(["another"]);
  });

  it("takes a unit out of service and retires its links without deleting them", async () => {
    const { registryId } = seedHaDevice();
    const assetId = seedAsset(world);
    unwrap(await linkHaEntity({ assetId, registryId, role: "primary" }));

    unwrap(await retireEquipment({ assetId, status: "removed", removedOn: "2026-09-05" }));

    const row = world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get();
    expect(row?.status).toBe("removed");
    expect(row?.removedOn).toBe("2026-09-05");
    // Not a replacement: nothing took its place, so nothing claims to have.
    expect(row?.replacedByAssetId).toBeNull();
    expect(
      world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).get()
        ?.linkState,
    ).toBe("retired");
  });

  it("refuses to retire a unit that was replaced", async () => {
    const oldId = seedAsset(world);
    unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "failure",
        newAsset: { name: "Replacement" },
      }),
    );
    expect(
      expectRefusal(
        await retireEquipment({ assetId: oldId, status: "retired", removedOn: "2026-09-02" }),
      ),
    ).toBe("already_replaced");
  });
});

/** Editing a House marker does not bump the equipment record's timestamp. */
function placeSensor(assetId: string) {
  writeTx(world.handle.db, tx => {
    tx.insert(modelRevision).values({
      id: "rev", modelId: "fixture", contentHash: "fixture", status: "current", schemaVersion: "1.0",
      generatedAtMs: 1, importedAtMs: 1, coordinateSystemJson: "{}", nodeCount: 1,
    }).run();
    tx.update(householdSetting).set({ currentModelRevisionId: "rev", currentModelId: "fixture" })
      .where(eq(householdSetting.id, "household")).run();
    tx.insert(modelNode).values({ id: "room-node", revisionId: "rev", nodeId: "room", kind: "room", name: "Workshop" }).run();
    tx.insert(assetPlacement).values({
      id: "marker", assetId, modelRevisionId: "rev", modelNodeId: "room", placementKind: "body",
      posX: 1, posY: 1, posZ: 1, symbol: "sensor", createdAtMs: 1, updatedAtMs: 1,
    }).run();
  });
}

describe("bulkCategorizeEquipment", () => {
  function request() {
    return { expectedAccountId: world.user.id, requestId: newId() };
  }

  function review(...ids: string[]) {
    const options = { nowMs: nowMs(), batteryThresholdPct: 20, batteryStaleHours: 24 };
    return listEquipment(world.handle.db, options).groups.flatMap(group => group.rows)
      .filter(row => ids.includes(row.id))
      .map(({ id, category, updatedAtMs, houseSymbol, locationId, categoryReviewHash }) =>
        ({ assetId: id, category, updatedAtMs, houseSymbol, locationId, categoryReviewHash }));
  }

  function readUnit(id: string) {
    return world.handle.db.select().from(asset).where(eq(asset.id, id)).get()!;
  }

  it("rechecks explicit symbols and missing markers, including rows already in the target category", async () => {
    const first = seedAsset(world);
    const second = seedAsset(world, { category: "network" });
    const selection = review(first, second);
    const submit = (houseSymbol: string | null) => bulkCategorizeEquipment({
      selection: selection.map(row => row.assetId === second ? { ...row, houseSymbol } : row),
      category: "network", ...request(),
    });
    expect(expectRefusal(await submit("sensor"))).toBe("equipment_changed");
    placeSensor(second);
    expect(expectRefusal(await submit(null))).toBe("equipment_changed");
    expect(expectRefusal(await submit("fan"))).toBe("equipment_changed");
    expect(expectRefusal(await submit("not-a-symbol"))).toBe("invalid_request");
    expect(readUnit(first).category).toBe("hvac");
    expect(expectRefusal(await submit("sensor"))).toBe("equipment_changed");
    expect(unwrap(await bulkCategorizeEquipment({
      selection: review(first, second), category: "network", ...request(),
    }))).toEqual({ changedCount: 1 });
  });

  it("refuses the whole selection when a marker moves rooms with the same symbol and equipment timestamp", async () => {
    const { db } = world.handle;
    const first = seedAsset(world, { name: "Sensor" });
    const moved = seedAsset(world, { name: "Sensor", locationId: null });
    placeSensor(moved);
    writeTx(db, tx => {
      tx.insert(modelNode).values({ id: "hall-node", revisionId: "rev", nodeId: "hall", kind: "room", name: "Hall" }).run();
      tx.insert(location).values([
        { id: "workshop", kind: "room", name: "Workshop", slug: "workshop", parentId: world.propertyId,
          modelRevisionId: "rev", modelNodeId: "room", createdAtMs: 1, updatedAtMs: 1 },
        { id: "hallway", kind: "room", name: "Hall", slug: "hallway", parentId: world.propertyId,
          modelRevisionId: "rev", modelNodeId: "hall", createdAtMs: 1, updatedAtMs: 1 },
      ]).run();
    });
    const input = { selection: review(first, moved), category: "electrical", ...request() };
    const original = input.selection.find(row => row.assetId === moved)!;
    expect(original).toMatchObject({ locationId: "workshop", houseSymbol: "sensor" });
    writeTx(db, tx => tx.update(assetPlacement).set({ modelNodeId: "hall", updatedAtMs: 2 })
      .where(eq(assetPlacement.assetId, moved)).run());
    expect(review(moved)[0]).toMatchObject({
      locationId: "hallway", houseSymbol: "sensor", updatedAtMs: original.updatedAtMs,
    });
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("equipment_changed");
    expect(readUnit(first).category).toBe("hvac");
    expect(readUnit(moved).category).toBe("hvac");
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    expect(unwrap(await bulkCategorizeEquipment({
      selection: review(first, moved), category: "electrical", ...request(),
    }))).toEqual({ changedCount: 2 });
  });

  it("checks the physical marker behind an assigned location and ignores movement within the same room", async () => {
    const { db } = world.handle;
    const first = seedAsset(world, { category: "appliance" });
    const moved = seedAsset(world, { category: "appliance", locationId: world.locationId });
    placeSensor(moved);
    const input = { selection: review(first, moved), category: "electrical", ...request() };
    const original = input.selection.find(row => row.assetId === moved)!;
    expect(original.locationId).toBe(world.locationId);
    writeTx(db, tx => {
      tx.insert(modelNode).values({ id: "hall-node", revisionId: "rev", nodeId: "hall", kind: "room", name: "Hall" }).run();
      tx.update(assetPlacement).set({ modelNodeId: "hall", updatedAtMs: 2 }).where(eq(assetPlacement.assetId, moved)).run();
    });
    const changed = review(moved)[0]!;
    expect(changed.categoryReviewHash).not.toBe(original.categoryReviewHash);
    expect(changed).toEqual({ ...original, categoryReviewHash: changed.categoryReviewHash });
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("equipment_changed");
    // Even a replacement with an identical symbol in the same room has a distinct identity.
    const beforeReplacement = { ...input, selection: review(first, moved), ...request() };
    writeTx(db, tx => tx.update(assetPlacement).set({ id: newId() }).where(eq(assetPlacement.assetId, moved)).run());
    expect(expectRefusal(await bulkCategorizeEquipment(beforeReplacement))).toBe("equipment_changed");
    expect(readUnit(first).category).toBe("appliance");
    expect(readUnit(moved).category).toBe("appliance");
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    const current = { ...input, selection: review(first, moved), ...request() };
    writeTx(db, tx => tx.update(assetPlacement).set({ posX: 2, updatedAtMs: 3 }).where(eq(assetPlacement.assetId, moved)).run());
    expect(unwrap(await bulkCategorizeEquipment(current))).toEqual({ changedCount: 2 });
  });

  it("rechecks the displayed HA product when the equipment is unchanged and ignores private serials and sync times", async () => {
    const { db } = world.handle;
    const first = seedAsset(world, { name: "Lamp", category: "appliance" });
    const linked = seedAsset(world, { name: "Lamp", category: "appliance" });
    const { deviceId } = seedHaDevice();
    writeTx(db, tx => {
      tx.insert(assetHaLink).values({
        id: newId(), assetId: linked, role: "primary", linkKind: "device", haDeviceId: deviceId,
        linkState: "active", createdAtMs: 1, updatedAtMs: 1,
      }).run();
    });
    const input = { selection: review(first, linked), category: "electrical", ...request() };
    const before = readUnit(linked);
    writeTx(db, tx => tx.update(haDevice).set({ modelCode: "VX-200" }).where(eq(haDevice.deviceId, deviceId)).run());
    expect(readUnit(linked)).toEqual(before);
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("equipment_changed");
    expect(readUnit(first).category).toBe("appliance");
    expect(readUnit(linked)).toEqual(before);
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    const current = { ...input, selection: review(first, linked), ...request() };
    writeTx(db, tx => tx.update(haDevice).set({ serialNumber: "PRIVATE-123", lastSeenMs: nowMs() + 1 })
      .where(eq(haDevice.deviceId, deviceId)).run());
    expect(review(first, linked)).toEqual(current.selection);
    const directory = listEquipment(db, { nowMs: nowMs(), batteryThresholdPct: 20, batteryStaleHours: 24 });
    expect(JSON.stringify(directory)).not.toContain("PRIVATE-123");
    expect(unwrap(await bulkCategorizeEquipment(current))).toEqual({ changedCount: 2 });
    writeTx(db, tx => tx.update(haDevice).set({ modelCode: "VX-300" }).where(eq(haDevice.deviceId, deviceId)).run());
    expect(unwrap(await bulkCategorizeEquipment(current))).toEqual({ changedCount: 2 });
    expect(db.select().from(auditLog).all()).toHaveLength(2);
  });

  it("updates only the category of reviewed units, skipping matches and replaying the original count", async () => {
    const db = world.handle.db;
    const { deviceId } = seedHaDevice();
    const { assetId } = unwrap(await createEquipment({
      name: "Controller", category: "appliance", notes: "Keep this note", haDeviceId: deviceId, locationId: world.locationId,
    }));
    const { assetId: software } = unwrap(await createEquipment({
      name: "Controller", category: "appliance", status: "planned", isVirtual: true,
    }));
    const already = seedAsset(world, { category: "network" });
    const other = seedAsset(world, { name: "Controller", category: "appliance" });
    const links = db.select().from(assetHaLink).all();
    const before = [assetId, software, already, other].map(readUnit);
    const input = { selection: review(assetId, software, already), category: "network", ...request() };
    expect(unwrap(await bulkCategorizeEquipment(input))).toEqual({ changedCount: 2 });
    expect(unwrap(await bulkCategorizeEquipment(input))).toEqual({ changedCount: 2 });
    expect(unwrap(await bulkCategorizeEquipment({
      ...input, selection: review(assetId, software, already), requestId: newId(),
    }))).toEqual({ changedCount: 0 });
    for (const row of before) {
      const current = readUnit(row.id);
      if (row.id === already || row.id === other) {
        expect(current).toEqual(row);
      } else {
        expect(current.updatedAtMs).toBeGreaterThan(row.updatedAtMs);
        expect(current).toEqual({ ...row, category: "network", updatedAtMs: current.updatedAtMs, updatedBy: world.user.id });
      }
    }
    expect(db.select().from(assetHaLink).all()).toEqual(links);
    const audits = db.select().from(auditLog).where(eq(auditLog.action, "updated")).all();
    expect(audits.map(row => row.entityId).sort()).toEqual([assetId, software].sort());
    for (const row of audits) {
      expect(row).toMatchObject({ actorUserId: world.user.id, requestId: input.requestId });
      expect(JSON.parse(row.changesJson!)).toEqual({ category: ["appliance", "network"] });
    }
  });

  it("binds the review to the original account before saving or confirming a retry", async () => {
    const first = seedAsset(world);
    const second = seedAsset(world);
    const peer = seedUser(world.handle, { username: "peer", name: "Peer" });
    const input = { selection: review(first), category: "network", ...request() };
    mocks.userId.current = peer.id;
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("equipment_account_changed");
    expect(readUnit(first).category).toBe("hvac");
    mocks.userId.current = world.user.id;
    expect(unwrap(await bulkCategorizeEquipment(input))).toEqual({ changedCount: 1 });
    mocks.userId.current = peer.id;
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("equipment_account_changed");
    expect(unwrap(await bulkCategorizeEquipment({
      ...input, expectedAccountId: peer.id, selection: review(second),
    }))).toEqual({ changedCount: 1 });
    expect(readUnit(first).updatedBy).toBe(world.user.id);
    expect(readUnit(second).updatedBy).toBe(peer.id);
  });

  it("confirms only the exact review after a lost response and preserves subsequent edits", async () => {
    const { db } = world.handle;
    const first = seedAsset(world, { name: "Controller" });
    const second = seedAsset(world, { name: "Controller" });
    placeSensor(first);
    const input = { selection: review(first), category: "network", ...request() };
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("internal");
    expect(readUnit(first).category).toBe("network");
    const receipt = db.select().from(idempotencyKey).get()!;
    expect(receipt.key.startsWith(EQUIPMENT_CATEGORY_RECEIPT_PREFIX)).toBe(true);
    for (const key of [receipt.key, receipt.key.toUpperCase()]) {
      expect(expectRefusal(await bulkRemoveEquipment({ assetIds: [first], idempotencyKey: key }))).toBe("invalid_request");
    }
    for (const patch of [
      { selection: review(second) }, { category: "other" },
      { selection: input.selection.map(row => ({ ...row, houseSymbol: null })) },
      { selection: input.selection.map(row => ({ ...row, locationId: null })) },
      { selection: input.selection.map(row => ({ ...row, categoryReviewHash: "0".repeat(64) })) },
    ]) {
      expect(expectRefusal(await bulkCategorizeEquipment({ ...input, ...patch }))).toBe("equipment_changed");
    }
    expect(readUnit(second).category).toBe("hvac");
    const noChange = { ...input, selection: review(first), requestId: newId() };
    expect(unwrap(await bulkCategorizeEquipment(noChange))).toEqual({ changedCount: 0 });
    unwrap(await bulkCategorizeEquipment({ ...noChange, category: "other", requestId: newId() }));
    const edited = readUnit(first);
    expect(unwrap(await bulkCategorizeEquipment(input))).toEqual({ changedCount: 1 });
    expect(unwrap(await bulkCategorizeEquipment(noChange))).toEqual({ changedCount: 0 });
    expect(readUnit(first)).toEqual(edited);
    expect(db.select().from(auditLog).all()).toHaveLength(2);

    const clock = { now: () => receipt.createdAtMs + 2 * 86_400_000 };
    runHousekeeping({ handle: world.handle, clock, checkpoint: false });
    expect(unwrap(await bulkCategorizeEquipment(input))).toEqual({ changedCount: 1 });
    expect(unwrap(await bulkCategorizeEquipment(noChange))).toEqual({ changedCount: 0 });
    expect(expectRefusal(await bulkCategorizeEquipment({ ...input, selection: review(second) }))).toBe("equipment_changed");
    expect(readUnit(second).category).toBe("hvac");
    expect(readUnit(first)).toEqual(edited);
    expect(db.select().from(auditLog).all()).toHaveLength(2);
  });

  it("rolls back the category and its audit when the receipt write fails", async () => {
    const { db, sqlite } = world.handle;
    const unit = seedAsset(world);
    const original = readUnit(unit);
    const input = { selection: review(unit), category: "network", ...request() };
    sqlite.exec("CREATE TEMP TRIGGER fail_category_receipt BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("internal");
    expect(readUnit(unit)).toEqual(original);
    expect(db.select().from(auditLog).all()).toHaveLength(0);
    sqlite.exec("DROP TRIGGER fail_category_receipt");
    expect(unwrap(await bulkCategorizeEquipment(input))).toEqual({ changedCount: 1 });
  });

  it("refuses the whole review when even a matching unit is stale or no longer active", async () => {
    const db = world.handle.db;
    const first = seedAsset(world);
    const second = seedAsset(world, { category: "network" });
    const initial = readUnit(first);
    const [current] = review(first);
    const matching = review(second)[0]!;
    const submit = (row: typeof matching) => bulkCategorizeEquipment({
      selection: [current, row], category: "network", ...request(),
    });
    expect(expectRefusal(await submit({ ...matching, assetId: newId() }))).toBe("equipment_changed");
    expect(expectRefusal(await submit({ ...matching, category: "other" }))).toBe("equipment_changed");
    expect(expectRefusal(await submit({ ...matching, updatedAtMs: matching.updatedAtMs - 1 }))).toBe("equipment_changed");
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: first }).where(eq(asset.id, second)).run());
    expect(expectRefusal(await submit(matching))).toBe("equipment_changed");
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: null, status: "removed", removedOn: "2026-09-01" })
      .where(eq(asset.id, second)).run());
    expect(expectRefusal(await submit(matching))).toBe("equipment_changed");
    expect(readUnit(first)).toEqual(initial);
    expect(db.select().from(auditLog).all()).toHaveLength(0);
  });

  it("requires a session, a valid category and a bounded, unique selection", async () => {
    const id = seedAsset(world);
    const row = review(id)[0]!;
    const input = { selection: [row], category: "other", ...request() };
    for (const invalid of [
      { selection: [] }, { selection: [row, row] }, { category: "unknown" },
      { selection: [{ ...row, houseSymbol: undefined }] },
      { selection: [{ ...row, categoryReviewHash: undefined }] }, { selection: [{ ...row, categoryReviewHash: "0".repeat(65) }] },
      { selection: [{ ...row, locationId: undefined }] }, { selection: [{ ...row, locationId: "" }] },
      { expectedAccountId: undefined }, { requestId: undefined }, { idempotencyKey: newId() },
      { selection: Array.from({ length: 1001 }, (_, index) => ({ ...row, assetId: String(index) })) },
    ]) {
      expect(expectRefusal(await bulkCategorizeEquipment({ ...input, ...invalid }))).toBe("invalid_request");
    }
    mocks.userId.current = null;
    expect(expectRefusal(await bulkCategorizeEquipment(input))).toBe("unauthorized");
    expect(readUnit(id).category).toBe("hvac");
  });

  it("preserves corrections in parked forms and reports conflicting intentional edits", async () => {
    const assetId = seedAsset(world, { name: "Sensor", category: "appliance" });
    const draft = { assetId, name: "Sensor", expectedCategory: "appliance", category: "appliance", locationId: world.locationId };
    unwrap(await bulkCategorizeEquipment({ selection: review(assetId), category: "safety", ...request() }));
    unwrap(await updateEquipment({ ...draft, notes: "Checked" }));
    expect(await updateEquipment({ ...draft, category: "electrical" })).toMatchObject({
      ok: false, error: "equipment_category_changed", details: { category: "safety" },
    });
    expect(readUnit(assetId)).toMatchObject({ category: "safety", notes: "Checked" });
    unwrap(await updateEquipment({ ...draft, category: "safety" }));
    unwrap(await updateEquipment({ ...draft, category: "electrical", expectedCategory: "safety" }));
    expect(readUnit(assetId).category).toBe("electrical");
  });
});

describe("bulkRemoveEquipment", () => {
  it("atomically removes selected units, retires their HA links, and keeps audit history", async () => {
    const firstLink = seedHaDevice();
    const secondLink = seedHaDevice();
    const firstId = seedAsset(world, { name: "Kitchen sensor" });
    const secondId = seedAsset(world, { name: "Garage controller", status: "planned" });
    const untouchedId = seedAsset(world, { name: "Heat pump" });
    unwrap(await linkHaEntity({ assetId: firstId, registryId: firstLink.registryId, role: "primary" }));
    const { linkId: secondLinkId } = unwrap(
      await linkHaEntity({ assetId: secondId, registryId: secondLink.registryId, role: "primary" }),
    );
    writeTx(world.handle.db, (tx) => {
      tx.update(assetHaLink)
        .set({ linkState: "renamed" })
        .where(eq(assetHaLink.id, secondLinkId))
        .run();
    });

    const result = unwrap(
      await bulkRemoveEquipment({
        assetIds: [firstId, secondId],
        idempotencyKey: "bulk-remove-request",
      }),
    );

    expect(result.removedCount).toBe(2);
    expect(result.removedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(mocks.freshSessionCalls.current).toBe(1);
    const removed = world.handle.db
      .select()
      .from(asset)
      .where(inArray(asset.id, [firstId, secondId]))
      .all();
    expect(removed.map((row) => row.status)).toEqual(["removed", "removed"]);
    expect(removed.every((row) => row.removedOn === result.removedOn)).toBe(true);
    expect(
      world.handle.db
        .select()
        .from(assetHaLink)
        .where(inArray(assetHaLink.assetId, [firstId, secondId]))
        .all()
        .map((row) => row.linkState),
    ).toEqual(["retired", "retired"]);
    expect(world.handle.db.select().from(asset).where(eq(asset.id, untouchedId)).get()?.status).toBe(
      "installed",
    );

    const audits = world.handle.db
      .select()
      .from(auditLog)
      .where(inArray(auditLog.entityId, [firstId, secondId]))
      .all();
    expect(audits).toHaveLength(2);
    expect(audits.every((row) => row.requestId === "bulk-remove-request")).toBe(true);

    // Retired bindings no longer reserve the registry entry, so the household can import it again.
    expect(
      listLinkableEntities(world.handle.db).entities.find(
        (entity) => entity.registryId === firstLink.registryId,
      )?.linkedAssetName,
    ).toBeNull();
  });

  it("changes nothing when any selected unit is no longer removable", async () => {
    const currentId = seedAsset(world, { name: "Current" });
    const alreadyRemovedId = seedAsset(world, { name: "Gone", status: "removed" });
    writeTx(world.handle.db, (tx) => {
      tx.update(asset).set({ removedOn: "2026-09-01" }).where(eq(asset.id, alreadyRemovedId)).run();
    });

    expect(
      expectRefusal(
        await bulkRemoveEquipment({
          assetIds: [currentId, alreadyRemovedId],
          idempotencyKey: "bulk-remove-conflict",
        }),
      ),
    ).toBe("equipment_changed");
    expect(world.handle.db.select().from(asset).where(eq(asset.id, currentId)).get()?.status).toBe(
      "installed",
    );
  });

  it("rejects oversized and duplicate batches before opening a write", async () => {
    const assetId = seedAsset(world);
    expect(
      expectRefusal(
        await bulkRemoveEquipment({
          assetIds: [assetId, assetId],
          idempotencyKey: "bulk-remove-duplicate",
        }),
      ),
    ).toBe("invalid_request");
    expect(
      expectRefusal(
        await bulkRemoveEquipment({
          assetIds: Array.from({ length: 1001 }, (_, index) => `asset-${index}`),
          idempotencyKey: "bulk-remove-oversized",
        }),
      ),
    ).toBe("invalid_request");
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).get()?.status).toBe(
      "installed",
    );
  });
});

describe("Home Assistant links", () => {
  it.each([
    { domain: "switch", deviceClass: "battery", unitOfMeasurement: "%" },
    { domain: "sensor", deviceClass: "temperature", unitOfMeasurement: "°C" },
    { domain: "sensor", deviceClass: "humidity", unitOfMeasurement: "%" },
    { domain: "sensor", deviceClass: "battery", unitOfMeasurement: "V" },
    { domain: "sensor", deviceClass: null, unitOfMeasurement: "%" },
    { domain: "sensor", deviceClass: "battery", unitOfMeasurement: null },
  ])("rejects $domain / $deviceClass / $unitOfMeasurement as battery level while retaining other roles", async measurement => {
    const assetId = seedAsset(world);
    const { db } = world.handle;
    const { registryId } = seedHaDevice();
    writeTx(db, tx => tx.update(haEntity).set(measurement)
      .where(eq(haEntity.registryId, registryId)).run());
    const item = listLinkableEntities(db).entities.find(row => row.registryId === registryId)!;
    expect(isBatteryPercentage(item)).toBe(false);
    expect(expectRefusal(await linkHaEntity({ assetId, registryId, role: "battery_level" }))).toBe("ha_battery_incompatible");
    unwrap(await linkHaEntity({ assetId, registryId, role: "status" }));
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all()).toMatchObject([{ role: "status" }]);
  });

  it("rolls back a new import and its whole-device link if a battery measurement changed", async () => {
    const { deviceId, registryId } = seedHaDevice();
    const { db } = world.handle;
    const input = { deviceId, name: "Sensor", category: "other", linkDevice: true,
      entities: [{ registryId, role: "battery_level" }] };
    writeTx(db, tx => tx.update(haEntity).set({ unitOfMeasurement: "mV" }).where(eq(haEntity.registryId, registryId)).run());
    expect(expectRefusal(await importHaDevice(input))).toBe("ha_battery_incompatible");
    expect(db.select().from(asset).all()).toHaveLength(0);
    expect(db.select().from(assetHaLink).all()).toHaveLength(0);
    writeTx(db, tx => tx.update(haEntity).set({ unitOfMeasurement: "%" }).where(eq(haEntity.registryId, registryId)).run());
    expect(unwrap(await importHaDevice(input))).toMatchObject({ created: true, linkCount: 2 });
  });

  it("requires a percentage entity for battery level even when a whole device has a canonical battery", async () => {
    const assetId = seedAsset(world);
    const { deviceId, registryId } = seedHaDevice();
    writeTx(world.handle.db, tx => tx.update(haDevice).set({ canonicalBatteryEntityId: registryId })
      .where(eq(haDevice.deviceId, deviceId)).run());
    expect(expectRefusal(await linkHaDevice({ assetId, deviceId, role: "battery_level" }))).toBe("ha_battery_incompatible");
    unwrap(await linkHaDevice({ assetId, deviceId, role: "primary" }));
    unwrap(await linkHaEntity({ assetId, registryId, role: "battery_level" }));
  });

  it.each(["unknown", "unavailable"])("accepts %s with battery metadata only from the same registry entry and address", async state => {
    const assetId = seedAsset(world);
    const { db } = world.handle;
    const { registryId, entityId } = seedHaDevice();
    const other = seedHaDevice();
    const at = nowMs();
    const options = { nowMs: at, today: "2026-09-05", batteryThresholdPct: 20, batteryStaleHours: 24 };
    const attributesJson = JSON.stringify({ device_class: "battery", unit_of_measurement: "%" });
    const reading = { registryId, entityId, state, attributesJson, lastUpdatedMs: at, lastChangedMs: at, observedAtMs: at };
    writeTx(db, tx => {
      tx.update(haEntity).set({ deviceClass: null, unitOfMeasurement: null }).where(eq(haEntity.registryId, registryId)).run();
      tx.insert(haEntityState).values([{ ...reading, registryId: other.registryId }, { ...reading, entityId: other.entityId }]).run();
    });
    const save = () => linkHaEntity({ assetId, registryId, role: "battery_level", expectedAccountId: world.user.id });
    expect(expectRefusal(await save())).toBe("ha_battery_incompatible");
    writeTx(db, tx => tx.update(haEntityState).set({ registryId }).where(eq(haEntityState.entityId, entityId)).run());
    unwrap(await save());
    const detail = () => readAssetDetail(db, assetId, options)!.battery;
    const directory = () => listEquipment(db, options).groups.flatMap(group => group.rows).find(item => item.id === assetId)!.battery;
    expect(detail()).toMatchObject({ state: "unknown", reason: state });
    expect(directory()).toEqual(detail());
    writeTx(db, tx => tx.update(haEntityState).set({ state: "43" }).where(eq(haEntityState.entityId, entityId)).run());
    expect(detail()).toMatchObject({ state: "value", percent: 43 });
    expect(directory()).toEqual(detail());
  });

  it("rechecks battery metadata on save and hides a conflicting reading without changing any link", async () => {
    const assetId = seedAsset(world);
    const other = seedAsset(world);
    const { db } = world.handle;
    const { registryId, entityId, deviceId } = seedHaDevice();
    const at = nowMs();
    const options = { nowMs: at, today: "2026-09-05", batteryThresholdPct: 20, batteryStaleHours: 24 };
    writeTx(db, tx => {
      tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, deviceId)).run();
      tx.insert(haEntityState).values({ registryId, entityId, state: "11", lastUpdatedMs: at, lastChangedMs: at, observedAtMs: at }).run();
    });
    const preview = () => equipmentDeviceChoices(db, linkTarget(db, other)!, { query: entityId }).devices[0]!;
    const item = () => listLinkableEntities(db, { query: entityId }).entities[0]!;
    expect(defaultEquipmentEntityRole(item(), [])).toBe("battery_level");
    expect(preview().battery?.address).toBe(entityId);
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "battery_level" }));
    expect(readAssetDetail(db, assetId, options)?.battery).toMatchObject({ state: "value", percent: 11 });
    for (const [device_class, unit_of_measurement] of [["humidity", "%"], ["battery", "V"]]) {
      writeTx(db, tx => tx.update(haEntityState).set({ attributesJson: JSON.stringify({ device_class, unit_of_measurement }) })
        .where(eq(haEntityState.entityId, entityId)).run());
      expect(defaultEquipmentEntityRole(item(), [])).toBe("status");
      expect(preview().battery).toBeNull();
      expect(isBatteryPercentage(preview().matchedReading!)).toBe(false);
      expect(isBatteryPercentage(readDeviceEntities(db, deviceId, { includeHidden: false })[0]!)).toBe(false);
      expect(expectRefusal(await linkHaEntity({ assetId: other, registryId, role: "battery_level", expectedAccountId: world.user.id })))
        .toBe("ha_battery_incompatible");
      const current = readAssetDetail(db, assetId, options)!;
      expect(current.haLinks).toMatchObject([{ id: linkId, state: null, role: "battery_level", linkState: "active" }]);
      expect(current.battery?.state).toBe("unknown");
      expect(listEquipment(db, options).groups.flatMap(group => group.rows).find(item => item.id === assetId)?.battery)
        .toEqual(current.battery);
    }
  });

  it("resolves the “link this unit” alert once a link exists", async () => {
    const { registryId } = seedHaDevice();
    const oldId = seedAsset(world);
    unwrap(await linkHaEntity({ assetId: oldId, registryId, role: "primary" }));
    const result = unwrap(
      await replaceEquipment({
        oldAssetId: oldId,
        replacedOn: "2026-09-01",
        reason: "failure",
        cloneHaLinks: false,
        newAsset: { name: "Replacement" },
      }),
    );

    const second = seedHaDevice();
    unwrap(
      await linkHaEntity({
        assetId: result.newAssetId,
        registryId: second.registryId,
        role: "primary",
      }),
    );
    const alert = world.handle.db
      .select()
      .from(appAlert)
      .where(eq(appAlert.entityId, result.newAssetId))
      .get();
    expect(alert?.resolvedAtMs).not.toBeNull();
  });

  it("refuses to repoint a link that is not missing", async () => {
    const first = seedHaDevice();
    const second = seedHaDevice();
    const assetId = seedAsset(world);
    const { linkId } = unwrap(
      await linkHaEntity({ assetId, registryId: first.registryId, role: "primary" }),
    );
    expect(
      expectRefusal(await relinkHa({ assetId, linkId, registryId: second.registryId, expectedAccountId: world.user.id, reviewKey: "0".repeat(64) })),
    ).toBe("link_not_missing");
  });

  it.each(["power", "battery_level"] as const)("checks live units and revalidates the %s replacement", async role => {
    const first = seedHaDevice();
    const matching = seedHaDevice();
    const wrong = seedHaDevice();
    const assetId = seedAsset(world);
    const db = world.handle.db;
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId: first.registryId, role }));
    writeTx(db, tx => {
      tx.update(haEntity).set({ deviceId: first.deviceId, deviceClass: null, unitOfMeasurement: null }).run();
      tx.update(haEntity).set({ removedAtMs: 42 }).where(eq(haEntity.registryId, first.registryId)).run();
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run();
      for (const { registryId, entityId } of [matching, wrong]) {
        const good = registryId === matching.registryId;
        const [device_class, unit_of_measurement] = role === "power" ? (good ? ["power","W"] : ["energy","kWh"])
          : (good ? ["battery","%"] : ["voltage","V"]);
        tx.insert(haEntityState).values({ registryId, entityId, state: "unavailable",
          attributesJson: JSON.stringify({ device_class, unit_of_measurement }),
          lastUpdatedMs: 1, lastChangedMs: 1, observedAtMs: 1 }).run();
      }
    });
    const source = missingRepairSource(db, assetId, linkId)!;
    const { options } = readRepairChoices(db, source);
    expect(options).toMatchObject([{ id: matching.registryId, evidence: "reading" }]);
    expect(options[0]!.context).toContain(role === "power" ? " · W" : " · %");
    expect(readRepairChoices(db, source, { query: wrong.entityId }).options).toHaveLength(0);
    expect(readRepairChoices(db, source, { selectedId: wrong.registryId }).options).toHaveLength(0);
    if (role === "battery_level") {
      writeTx(db, tx => tx.update(haEntity).set({ deviceClass: "battery", unitOfMeasurement: "%" })
        .where(eq(haEntity.registryId, wrong.registryId)).run());
      expect(readRepairChoices(db, source, { query: wrong.entityId }).options).toHaveLength(0);
      expect(readRepairChoices(db, source, { selectedId: wrong.registryId }).options).toHaveLength(0);
    }
    writeTx(db, tx => tx.update(haEntity).set({ uniqueId: "changed-identity" }).where(eq(haEntity.registryId, matching.registryId)).run());
    expect(expectRefusal(await relinkHa({ assetId, linkId, registryId: matching.registryId,
      expectedAccountId: world.user.id, reviewKey: options[0]!.reviewKey, suggested: options[0]!.suggested }))).toBe("ha_repair_changed");
    writeTx(db, tx => tx.update(haEntityState).set({ registryId: first.registryId })
      .where(eq(haEntityState.entityId, matching.entityId)).run());
    expect(readRepairChoices(db, source).options.some(r => r.evidence === "reading")).toBe(false);
  });

  it("repoints a missing link and records the repair", async () => {
    const first = seedHaDevice();
    const second = seedHaDevice();
    const assetId = seedAsset(world);
    const { linkId } = unwrap(
      await linkHaEntity({ assetId, registryId: first.registryId, role: "primary" }),
    );
    // Simulate what the registry sync does when the entity disappears.
    writeTx(world.handle.db, (tx) => {
      tx.update(assetHaLink)
        .set({ linkState: "missing" })
        .where(eq(assetHaLink.id, linkId))
        .run();
    });

    const source = missingRepairSource(world.handle.db, assetId, linkId)!;
    const option = readRepairChoices(world.handle.db, source, { query: second.entityId }).options[0]!;
    const input = { assetId, linkId, registryId: second.registryId, expectedAccountId: world.user.id, reviewKey: option.reviewKey };
    expect(expectRefusal(await relinkHa({ ...input, expectedAccountId: "another-account" }))).toBe("ha_link_account_changed");
    const otherId = seedAsset(world, {name: "Guest thermostat"});
    unwrap(await linkHaEntity({ assetId: otherId, registryId: second.registryId, role: "status" }));
    expect(expectRefusal(await relinkHa(input))).toBe("ha_repair_changed");
    const reviewed = readRepairChoices(world.handle.db, source, { selectedId: second.registryId }).options[0]!;
    expect(reviewed.otherEquipment).toEqual(["Guest thermostat"]);
    unwrap(await relinkHa({ ...input, reviewKey: reviewed.reviewKey }));
    const row = world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.id, linkId)).get();
    expect(row).toMatchObject({ linkState: "active", haEntityRegistryId: second.registryId, role: "primary" });
    const previousReview = { accountId: world.user.id, state: "missing", targetId: first.registryId, changedAtMs: source.changedAt };
    expect(expectRefusal(await unlinkHa({ assetId, linkId, expected: previousReview }))).toBe("ha_repair_changed");
    expect(expectRefusal(await setHaLinkState({ assetId, linkId, linkState: "retired", expected: previousReview }))).toBe("ha_repair_changed");
    expect(missingRepairSource(world.handle.db, assetId, linkId)).toBeUndefined();
  });

  it("lets the member review a whole-device identifier match and resolves only its exact warning", async () => {
    const previous = seedHaDevice();
    const next = seedHaDevice();
    const unrelated = seedHaDevice(); // Same friendly name and model.
    const assetId = seedAsset(world, { name: "Fixture heat exchanger" });
    const { linkId } = unwrap(await linkHaDevice({ assetId, deviceId: previous.deviceId, role: "primary", notes: "Wall unit" }));
    writeTx(world.handle.db, tx => {
      tx.update(haDevice).set({ identifiersJson: JSON.stringify([["fixture", "hardware-1"]]) }).where(inArray(haDevice.deviceId, [previous.deviceId,next.deviceId])).run();
      tx.update(haDevice).set({ removedAtMs: 42 }).where(eq(haDevice.deviceId, previous.deviceId)).run();
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run();
      for (const id of [linkId,"different-link"]) tx.insert(appAlert).values({ id: newId(), kind: "ha_link_missing", severity: "warning", title: "Missing",
        entityTable: "asset_ha_link", entityId: id, dedupeKey: `ha_link_missing:${id}`, firstSeenAtMs: 42,lastSeenAtMs: 42 }).run();
    });
    const source = missingRepairSource(world.handle.db, assetId, linkId)!;
    const choices = readRepairChoices(world.handle.db, source);
    expect(choices.options).toEqual([expect.objectContaining({ id: next.deviceId, evidence: "identifier" })]);
    expect(choices.options.map(entry => entry.id)).not.toContain(unrelated.deviceId);
    unwrap(await relinkHa({ assetId, linkId, registryId: next.deviceId, expectedAccountId: world.user.id, reviewKey: choices.options[0]!.reviewKey }));
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.id, linkId)).get()).toMatchObject({ haDeviceId: next.deviceId,
      haEntityRegistryId: null, role: "primary", notes: "Wall unit", linkKind: "device", linkState: "active" });
    const warnings = world.handle.db.select().from(appAlert).all();
    expect(warnings.find(row => row.entityId===linkId)?.resolvedAtMs).toEqual(expect.any(Number));
    expect(warnings.find(row => row.entityId==="different-link")?.resolvedAtMs).toBeNull();
  });

  it.each(["retire", "remove"])("resolves the warning when the member chooses to %s a missing connection", async operation => {
    const { registryId } = seedHaDevice();
    const assetId = seedAsset(world);
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "status" }));
    writeTx(world.handle.db, tx => {
      tx.update(haEntity).set({ removedAtMs: 42 }).where(eq(haEntity.registryId, registryId)).run();
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run();
      tx.insert(appAlert).values({ id: newId(), kind: "ha_link_missing", severity: "warning", title: "Missing", entityTable: "asset_ha_link",
        entityId: linkId, dedupeKey: `ha_link_missing:${linkId}`, firstSeenAtMs: 42,lastSeenAtMs: 42 }).run();
    });
    if (operation === "remove") unwrap(await unlinkHa({assetId,linkId}));
    else unwrap(await setHaLinkState({assetId,linkId,linkState: "retired"}));
    expect(world.handle.db.select().from(appAlert).where(eq(appAlert.entityId,linkId)).get()?.resolvedAtMs).toEqual(expect.any(Number));
    if (operation === "retire") {
      unwrap(await setHaLinkState({ assetId, linkId, linkState: "active" }));
      expect(missingRepairSource(world.handle.db,assetId,linkId)?.previousId).toBe(registryId);
    }
  });

  it("refuses to mark a missing link active by hand", async () => {
    const { registryId } = seedHaDevice();
    const assetId = seedAsset(world);
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "primary" }));
    writeTx(world.handle.db, (tx) => {
      tx.update(assetHaLink)
        .set({ linkState: "missing" })
        .where(eq(assetHaLink.id, linkId))
        .run();
    });
    expect(expectRefusal(await setHaLinkState({ assetId, linkId, linkState: "active" }))).toBe(
      "link_still_missing",
    );
  });

  it("refuses to touch a link that belongs to another unit", async () => {
    const { registryId } = seedHaDevice();
    const assetId = seedAsset(world);
    const otherId = seedAsset(world, { name: "Other" });
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "primary" }));
    expect(expectRefusal(await unlinkHa({ assetId: otherId, linkId }))).toBe(
      "link_asset_mismatch",
    );
  });

  it("removes a link created by mistake", async () => {
    const { registryId } = seedHaDevice();
    const assetId = seedAsset(world);
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "primary" }));
    unwrap(await unlinkHa({ assetId, linkId }));
    expect(
      world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.id, linkId)).all(),
    ).toHaveLength(0);
  });
});

describe("systems", () => {
  function readSystem(id: string) {
    return world.handle.db.select().from(system).where(eq(system.id, id)).get()!;
  }

  function readMembers(id: string) {
    return world.handle.db.select().from(systemAsset).where(eq(systemAsset.systemId, id)).all();
  }

  function deleteReview(systemId: string) {
    const coverage = world.handle.db.select().from(systemLocation).where(eq(systemLocation.systemId, systemId)).all();
    return {
      systemId, expectedAccountId: world.user.id,
      expected: {
        updatedAtMs: readSystem(systemId).updatedAtMs,
        memberAssetIds: readMembers(systemId).map(row => row.assetId),
        locationIds: coverage.map(row => row.locationId),
      },
    };
  }

  function replacement(oldAssetId: string, existingAssetId?: string) {
    const { db } = world.handle;
    const detail = readAssetDetail(db, oldAssetId, {
      today: "2026-09-01", nowMs: nowMs(), batteryThresholdPct: 20, batteryStaleHours: 24,
    })!;
    const moveSystems = detail.systems.filter(row => row.status === "active")
      .map(({ id, name, kind, role, updatedAtMs }) => ({ id, name, kind, role, updatedAtMs }));
    return {
      oldAssetId, existingAssetId, replacedOn: "2026-09-01", reason: "failure", idempotencyKey: newId(),
      newAsset: existingAssetId ? undefined : { name: "Replacement" },
      review: {
        accountId: world.user.id, oldUpdatedAtMs: detail.asset.updatedAtMs, moveSystems,
        spare: existingAssetId ? {
          id: existingAssetId, updatedAtMs: db.select().from(asset).where(eq(asset.id, existingAssetId)).get()!.updatedAtMs,
        } : null,
      },
    };
  }

  it("moves active memberships in place at capacity and keeps coverage, decommissioned links and open tasks", async () => {
    const { db } = world.handle;
    const old = seedAsset(world);
    const others = Array.from({ length: SYSTEM_MEMBER_LIMIT - 1 }, () => ({ assetId: seedAsset(world) }));
    const details = { name: "Heating", kind: "heating", members: [{ assetId: old, role: "valve" }, ...others] };
    const { systemId } = unwrap(await upsertSystem({ ...details, locationIds: [world.locationId] }));
    const before = readSystem(systemId);
    const { systemId: former } = unwrap(await upsertSystem({
      name: "Previous", kind: "water", status: "decommissioned", members: [{ assetId: old }],
    }));
    writeTx(db, tx => tx.insert(maintenanceOccurrence).values({
      id: newId(), source: "manual", assetId: old, title: "Check valve", status: "pending",
      dueDate: "2026-09-01", originalDueDate: "2026-09-01", assignmentMode: "shared",
      createdAtMs: nowMs(), updatedAtMs: nowMs(),
    }).run());
    const input = replacement(old);
    expect(input.review.moveSystems).toMatchObject([{ id: systemId, role: "valve" }]);
    const { newAssetId } = unwrap(await replaceEquipment(input));
    expect(mocks.freshSessionCalls.current).toBe(1);
    const members = readMembers(systemId);
    expect(members).toHaveLength(SYSTEM_MEMBER_LIMIT);
    expect(members).toContainEqual({ systemId, assetId: newAssetId, role: "valve" });
    expect(members.map(row => row.assetId).sort()).toEqual([newAssetId, ...others.map(row => row.assetId)].sort());
    expect(readSystem(systemId).updatedAtMs).toBeGreaterThan(before.updatedAtMs);
    expect(readMembers(former)).toMatchObject([{ assetId: old }]);
    expect(db.select().from(systemLocation).all()).toEqual([{ systemId, locationId: world.locationId }]);
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: old, status: "pending" }]);
    const expected = { updatedAtMs: before.updatedAtMs, memberAssetIds: details.members.map(row => row.assetId) };
    expect(expectRefusal(await upsertSystem({ ...details, systemId, expected }))).toBe("system_changed");
  });

  it("merges compatible spare roles, leaves unrelated groups alone and confirms an exact retry after a later edit", async () => {
    const { db } = world.handle;
    const old = seedAsset(world);
    const spare = seedAsset(world, { status: "planned" });
    const pair = async (name: string, role: string | null, spareRole: string | null) => unwrap(await upsertSystem({
      name, kind: "heating", members: [{ assetId: old, role }, { assetId: spare, role: spareRole }],
    })).systemId;
    const one = await pair("One", null, "primary");
    const two = await pair("Two", "primary", null);
    const three = await pair("Three", "primary", "primary");
    const { systemId: other } = unwrap(await upsertSystem({
      name: "Other", kind: "water", members: [{ assetId: spare, role: "valve" }],
    }));
    const input = replacement(old, spare);
    const saved = unwrap(await replaceEquipment(input));
    expect(saved.newAssetId).toBe(spare);
    for (const id of [one, two, three]) {
      expect(readMembers(id)).toEqual([{ systemId: id, assetId: spare, role: "primary" }]);
    }
    expect(readMembers(other)).toMatchObject([{ assetId: spare, role: "valve" }]);
    unwrap(await upsertSystem({ systemId: one, name: "One", kind: "heating", members: [] }));
    expect(unwrap(await replaceEquipment(input))).toEqual(saved);
    expect(readMembers(one)).toEqual([]);
    expect(expectRefusal(await replaceEquipment({ ...input, reason: "end_of_life" }))).toBe("replacement_changed");
    const audits = db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
    expect(audits.map(row => row.entityId).sort()).toEqual([one, two, three].sort());
    expect(audits.every(row => row.actorUserId === world.user.id && row.entityTable === "system")).toBe(true);
    expect(db.select().from(assetReplacement).all()).toHaveLength(1);
  });

  it("rolls back the swap on conflicting roles and lets the user keep the original memberships", async () => {
    const { db } = world.handle;
    const old = seedAsset(world);
    const spare = seedAsset(world, { status: "planned" });
    const { systemId } = unwrap(await upsertSystem({
      name: "Heating", kind: "heating", members: [{ assetId: old, role: "intake" }, { assetId: spare, role: "return" }],
    }));
    const before = readMembers(systemId);
    const input = replacement(old, spare);
    expect(expectRefusal(await replaceEquipment(input))).toBe("replacement_system_role_conflict");
    expect(db.select().from(assetReplacement).all()).toHaveLength(0);
    expect(db.select().from(asset).where(eq(asset.id, spare)).get()?.status).toBe("planned");
    expect(readMembers(systemId)).toEqual(before);
    const unchecked = { ...input, review: { ...input.review, moveSystems: undefined } };
    const result = unwrap(await replaceEquipment(unchecked));
    expect(unwrap(await replaceEquipment(unchecked))).toEqual(result);
    expect(readMembers(systemId)).toEqual(before);
  });

  it("requires the whole active membership review even when the equipment revision is unchanged", async () => {
    const { db } = world.handle;
    const old = seedAsset(world);
    const details = { name: "Heating", kind: "heating", members: [{ assetId: old, role: "intake" }] };
    const { systemId } = unwrap(await upsertSystem(details));
    const input = replacement(old);
    const entry = input.review.moveSystems[0]!;
    const submit = (moveSystems: typeof input.review.moveSystems) =>
      replaceEquipment({ ...input, review: { ...input.review, moveSystems } });
    expect(expectRefusal(await submit([]))).toBe("invalid_request");
    expect(expectRefusal(await submit([entry, entry]))).toBe("invalid_request");
    for (const change of [{ id: newId() }, { role: null }, { name: "Other" }, { kind: "other" as const }, { updatedAtMs: 1 }]) {
      expect(expectRefusal(await submit([{ ...entry, ...change }]))).toBe("replacement_systems_changed");
    }
    const { systemId: added } = unwrap(await upsertSystem({ ...details, name: "New" }));
    expect(expectRefusal(await replaceEquipment(input))).toBe("replacement_systems_changed");
    const latest = replacement(old);
    unwrap(await upsertSystem({ ...details, systemId: added, status: "decommissioned" }));
    expect(expectRefusal(await replaceEquipment(latest))).toBe("replacement_systems_changed");
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, old)).run());
    expect(expectRefusal(await replaceEquipment(input))).toBe("replacement_changed");
    expect(db.select().from(asset).all()).toHaveLength(1);
    expect(db.select().from(assetReplacement).all()).toHaveLength(0);
    expect(readMembers(systemId)).toEqual([{ systemId, assetId: old, role: "intake" }]);
  });

  it("checks only reviewed equipment rooms, preserves manual coverage and safely retries a saved selection", async () => {
    const db = world.handle.db;
    const a = seedAsset(world, { locationId: null });
    placeSensor(a);
    const room = newId();
    writeTx(db, tx => tx.insert(location).values({
      id: room, parentId: world.propertyId, slug: "workshop", kind: "room", name: "Workshop",
      modelRevisionId: "rev", modelNodeId: "room", createdAtMs: 1, updatedAtMs: 1,
    }).run());
    const b = seedAsset(world, { locationId: room });
    const first = { assetId: a, locationId: room };
    const second = { assetId: b, locationId: room };
    const input = {
      name: "Heating", kind: "heating", members: [{ assetId: a, role: "valve" }, { assetId: b }],
      locationIds: [room, world.locationId], coverageSources: [first, second], idempotencyKey: newId(),
    };
    for (const change of [
      { members: [{ assetId: a }] }, { locationIds: [world.locationId] }, { coverageSources: [first, first] },
      { coverageSources: [{ ...first, locationId: world.locationId }] },
    ]) {
      expect(expectRefusal(await upsertSystem({ ...input, ...change }))).toBe("equipment_changed");
    }
    expect(db.select().from(system).all()).toHaveLength(0);
    const saved = unwrap(await upsertSystem(input));
    const before = readSystem(saved.systemId);
    const edit = { ...input, ...saved, name: "Heat", idempotencyKey: newId() };
    writeTx(db, tx => tx.update(assetPlacement).set({ needsReconciliation: true }).where(eq(assetPlacement.assetId, a)).run());
    expect(unwrap(await upsertSystem(input))).toEqual(saved);
    expect(expectRefusal(await upsertSystem(edit))).toBe("equipment_changed");
    writeTx(db, tx => tx.update(asset).set({ locationId: world.locationId }).where(eq(asset.id, b)).run());
    expect(expectRefusal(await upsertSystem({ ...edit, coverageSources: [second] }))).toBe("equipment_changed");
    expect(readSystem(saved.systemId)).toEqual(before);
    expect(readMembers(saved.systemId)).toContainEqual({ systemId: saved.systemId, assetId: a, role: "valve" });
    expect(db.select().from(systemLocation).all().map(row => row.locationId).sort()).toEqual([room, world.locationId].sort());
    unwrap(await upsertSystem({ ...edit, coverageSources: undefined }));
    expect(readSystem(saved.systemId).name).toBe("Heat");
  });

  function houseReview() {
    const a = seedAsset(world);
    const b = seedAsset(world, { status: "planned" });
    placeSensor(a);
    writeTx(world.handle.db, tx => tx.insert(assetPlacement).values({
      id: "second-marker", assetId: b, modelRevisionId: "rev", modelNodeId: "room", placementKind: "body",
      posX: 2, posY: 1, posZ: 1, symbol: "motion_sensor", createdAtMs: 1, updatedAtMs: 1,
    }).run());
    const rows = houseGroupCandidates(world.handle.db).map(({ id, reviewHash }) => ({ assetId: id, reviewHash }));
    expect(rows).toHaveLength(2);
    return { a, b, review: { accountId: world.user.id, group: "sensors", rows } };
  }

  it("retains product and model codes when reviewing same-name variants from House", () => {
    const { a, b } = houseReview();
    const model = {
      manufacturer: "Fixture", modelName: "Sensor", modelCode: "VX-1", productCode: "P01",
      category: "appliance" as const, key: null, haDeviceId: "example",
    };
    const rows = (code: string) => houseGroupCandidates(world.handle.db, undefined, new Map([
      [a, { ...model, modelCode: code }], [b, { ...model, modelCode: "VX-2", productCode: "VX-2" }],
    ]));
    const first = rows("VX-1");
    const reviewed = first.find(row => row.id === a)!;
    expect(reviewed.reference).toContain("Fixture Sensor VX-1 P01");
    expect(first.find(row => row.id === b)!.reference.match(/VX-2/g)).toHaveLength(1);
    expect(rows("VX-3").find(row => row.id === a)!.reviewHash).not.toBe(reviewed.reviewHash);
  });

  it("checks the exact House selection, account and group on both system actions", async () => {
    const { a, b, review } = houseReview();
    const { systemId } = unwrap(await upsertSystem({ name: "Existing", kind: "other" }));
    const create = { name: "Sensors", kind: "other", members: [{ assetId: a }, { assetId: b }] };
    const add = { systemId, assetIds: [a, b], idempotencyKey: newId() };
    const first = review.rows[0]!;
    const second = review.rows[1]!;
    for (const expectedHouseGroup of [
      { ...review, group: "lights" }, { ...review, group: "sensor" },
      { ...review, rows: [first] }, { ...review, rows: [first, first] },
      { ...review, rows: [first, { ...second, assetId: newId() }] },
      { ...review, rows: [first, { ...second, reviewHash: first.reviewHash }] },
    ]) {
      expect(expectRefusal(await upsertSystem({ ...create, expectedHouseGroup }))).toBe("house_group_changed");
      expect(expectRefusal(await addSystemMembers({ ...add, expectedHouseGroup }))).toBe("house_group_changed");
    }
    const wrongAccount = { ...review, accountId: newId() };
    expect(expectRefusal(await upsertSystem({ ...create, expectedHouseGroup: wrongAccount }))).toBe("account_changed");
    expect(expectRefusal(await addSystemMembers({ ...add, expectedHouseGroup: wrongAccount }))).toBe("account_changed");
    expect(expectRefusal(await upsertSystem({ ...create, systemId, expectedHouseGroup: review }))).toBe("house_group_changed");
    expect(readSystem(systemId).name).toBe("Existing");
    expect(readMembers(systemId)).toEqual([]);
    expect(world.handle.db.select().from(system).all()).toHaveLength(1);
    for (const expectedTarget of [{ name: "Original", kind: "other" }, { name: "Existing", kind: "electrical" }]) {
      expect(expectRefusal(await addSystemMembers({ ...add, expectedHouseGroup: review, expectedTarget }))).toBe("system_changed");
    }
    expect(readMembers(systemId)).toEqual([]);
    const input = { ...add, expectedHouseGroup: { ...review, rows: [second, first] },
      expectedTarget: { name: "Existing", kind: "other" } };
    expect(unwrap(await addSystemMembers(input)).addedCount).toBe(2);
    expect(unwrap(await addSystemMembers(input)).addedCount).toBe(2);
    expect(expectRefusal(await addSystemMembers({ ...input, idempotencyKey: newId() }))).toBe("house_group_changed");
  });

  it("protects only House creation against active name collisions and saves a reviewed subset once", async () => {
    const { review } = houseReview();
    const first = review.rows[0]!;
    const input = {
      name: "Room sensors", kind: "other", idempotencyKey: newId(), members: [{ assetId: first.assetId }],
      expectedHouseGroup: { ...review, rows: [first] },
    };
    const details = { name: "ROOM    Sensors", kind: "other" };
    const { systemId } = unwrap(await upsertSystem(details));
    expect(expectRefusal(await upsertSystem(input))).toBe("system_name_taken");
    expect(expectRefusal(await upsertSystem({ ...input, reviewedActiveNames: [systemId] }))).toBe("system_name_taken");
    unwrap(await upsertSystem({ ...details, systemId, status: "decommissioned" }));
    const created = unwrap(await upsertSystem(input));
    expect(unwrap(await upsertSystem(input))).toEqual(created);
    expect(readMembers(created.systemId)).toEqual([{ systemId: created.systemId, assetId: first.assetId, role: null }]);
    expect(houseGroupCandidates(world.handle.db).map(row => row.id)).toEqual([review.rows[1]!.assetId]);
    unwrap(await upsertSystem(details));
  });

  it("accepts just one concurrent save when both editors reviewed equivalent names as unused", async () => {
    const assetId = seedAsset(world);
    const results = await Promise.all([
      upsertSystem({ name: "Lämpö pumppu", kind: "heating", idempotencyKey: newId(), reviewedActiveNames: [] }),
      upsertSystem({ name: "  LA\u0308MPO\u0308   PUMPPU ", kind: "other", idempotencyKey: newId(),
        members: [{ assetId }], expectedSymbols: [{ assetId, houseSymbol: null }], reviewedActiveNames: [] }),
    ]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ ok: false, error: "system_name_taken" }));
    const active = world.handle.db.select().from(system).all();
    expect(active).toHaveLength(1);
    expect(readMembers(active[0]!.id)).toHaveLength(results[1]?.ok ? 1 : 0);
    // Distinct spellings with and without accents need not refer to the same system.
    unwrap(await upsertSystem({ name: "Lampo pumppu", kind: "heating", reviewedActiveNames: [] }));
  });

  it("allows a separate system only for the exact reviewed matches, and confirms a lost reply once", async () => {
    const details = { name: "Kitchen lights", kind: "electrical" };
    const { systemId: one } = unwrap(await upsertSystem(details));
    const { systemId: two } = unwrap(await upsertSystem({ ...details, reviewedActiveNames: [one] }));
    for (const reviewedActiveNames of [[one], [two, newId()], [one, two, newId()]]) {
      expect(expectRefusal(await upsertSystem({ ...details, reviewedActiveNames }))).toBe("system_name_taken");
    }
    expect(expectRefusal(await upsertSystem({ ...details, reviewedActiveNames: [one, one] }))).toBe("invalid_request");
    const submit = { ...details, reviewedActiveNames: [two, one], idempotencyKey: newId() };
    const third = unwrap(await upsertSystem(submit));
    expect(unwrap(await upsertSystem(submit))).toEqual(third);
    expect(world.handle.db.select().from(system).all()).toHaveLength(3);
    unwrap(await upsertSystem({ ...details, systemId: two, status: "decommissioned" }));
    expect(expectRefusal(await upsertSystem({ ...details, reviewedActiveNames: [one, two, third.systemId] })))
      .toBe("system_name_taken");
  });

  it("protects renames and reactivation while allowing decommissioned names to be reused", async () => {
    const assetId = seedAsset(world);
    const details = { name: "Water", kind: "water" };
    const { systemId: original } = unwrap(await upsertSystem(details));
    const { systemId } = unwrap(await upsertSystem({
      name: "Garden", kind: "irrigation", members: [{ assetId, role: "Tap" }], locationIds: [world.locationId],
    }));
    const before = readSystem(systemId);
    const rename = { systemId, name: "WATER", kind: "irrigation", reviewedActiveNames: [] };
    expect(expectRefusal(await upsertSystem(rename))).toBe("system_name_taken");
    expect(readSystem(systemId)).toEqual(before);
    expect(readMembers(systemId)).toEqual([{ systemId, assetId, role: "Tap" }]);
    expect(world.handle.db.select().from(systemLocation).where(eq(systemLocation.systemId, systemId)).all())
      .toEqual([{ systemId, locationId: world.locationId }]);
    unwrap(await upsertSystem({ ...rename, status: "decommissioned" }));
    expect(expectRefusal(await upsertSystem(rename))).toBe("system_name_taken");
    expect(readSystem(systemId).status).toBe("decommissioned");
    unwrap(await upsertSystem({ ...details, systemId: original, status: "decommissioned" }));
    unwrap(await upsertSystem(rename));
    expect(readSystem(systemId).status).toBe("active");
  });

  it("lets a pre-existing duplicate keep its name while editing or take a distinct name", async () => {
    const details = { name: "Lights", kind: "electrical" };
    const { systemId } = unwrap(await upsertSystem(details));
    const legacy = newId();
    writeTx(world.handle.db, tx => tx.insert(system).values({
      id: legacy, name: "LIGHTS", kind: "electrical", createdAtMs: 1, updatedAtMs: 1,
    }).run());
    unwrap(await upsertSystem({ ...details, systemId, description: "Inside", reviewedActiveNames: [] }));
    expect(readSystem(systemId).description).toBe("Inside");
    unwrap(await upsertSystem({ ...details, systemId: legacy, name: "Outdoor lights", reviewedActiveNames: [] }));
    expect(readSystem(legacy).name).toBe("Outdoor lights");
    expect(expectRefusal(await upsertSystem({ ...details, systemId: legacy, reviewedActiveNames: [] }))).toBe("system_name_taken");
    unwrap(await upsertSystem({ ...details, systemId: legacy, reviewedActiveNames: [systemId] }));
  });

  it.each(["symbol", "name", "room", "model", "status", "system"])(
    "rejects the whole House selection after a change to one unit's %s", async change => {
      const { a, b, review: expectedHouseGroup } = houseReview();
      const db = world.handle.db;
      const { systemId } = unwrap(await upsertSystem({ name: "Existing", kind: "other" }));
      writeTx(db, tx => {
        if (change === "symbol") tx.update(assetPlacement).set({ symbol: "motion_sensor" }).where(eq(assetPlacement.assetId, a)).run();
        if (change === "name") tx.update(asset).set({ name: "Renamed" }).where(eq(asset.id, a)).run();
        if (change === "room") tx.update(location).set({ name: "Office" }).where(eq(location.id, world.locationId)).run();
        if (change === "model") tx.update(asset).set({ modelName: "A" }).where(eq(asset.id, a)).run();
        if (change === "status") tx.update(asset).set({ status: "installed" }).where(eq(asset.id, b)).run();
        if (change === "system") tx.insert(systemAsset).values({ systemId, assetId: a }).run();
      });
      const before = readMembers(systemId);
      expect(expectRefusal(await upsertSystem({
        name: "Sensors", kind: "other", members: [{ assetId: a }, { assetId: b }], expectedHouseGroup,
      }))).toBe("house_group_changed");
      expect(expectRefusal(await addSystemMembers({
        systemId, assetIds: [a, b], expectedHouseGroup, idempotencyKey: newId(),
      }))).toBe("house_group_changed");
      expect(readMembers(systemId)).toEqual(before);
      expect(db.select().from(system).all()).toHaveLength(1);
    },
  );

  it("checks the full symbol review before creating a system or adding any members", async () => {
    const a = seedAsset(world);
    const b = seedAsset(world);
    const { systemId } = unwrap(await upsertSystem({ name: "Existing", kind: "heating" }));
    const before = readSystem(systemId);
    const create = { name: "New", kind: "heating", members: [{ assetId: a }, { assetId: b }], idempotencyKey: newId() };
    const add = { systemId, assetIds: [a, b], idempotencyKey: newId() };
    const first = { assetId: a, houseSymbol: null };
    const second = { assetId: b, houseSymbol: "sensor" };
    placeSensor(b);
    for (const expectedSymbols of [
      [first], [first, first], [first, { ...second, assetId: newId() }],
      [first, { ...second, houseSymbol: null }], [first, { ...second, houseSymbol: "fan" }],
    ]) {
      expect(expectRefusal(await upsertSystem({ ...create, expectedSymbols }))).toBe("equipment_changed");
      expect(expectRefusal(await addSystemMembers({ ...add, expectedSymbols }))).toBe("equipment_changed");
    }
    const expectedSymbols = [second, first];
    expect(expectRefusal(await addSystemMembers({
      ...add, expectedSymbols: [first, { ...second, houseSymbol: "unknown" }],
    }))).toBe("invalid_request");
    expect(readSystem(systemId)).toEqual(before);
    expect(readMembers(systemId)).toEqual([]);
    expect(world.handle.db.select().from(system).all()).toHaveLength(1);

    const created = unwrap(await upsertSystem({ ...create, expectedSymbols }));
    expect(unwrap(await addSystemMembers({ ...add, expectedSymbols })).addedCount).toBe(2);
    writeTx(world.handle.db, tx => tx.update(assetPlacement).set({ symbol: null }).where(eq(assetPlacement.assetId, b)).run());
    expect(unwrap(await upsertSystem({ ...create, expectedSymbols }))).toEqual(created);
    expect(unwrap(await addSystemMembers({ ...add, expectedSymbols })).addedCount).toBe(2);
    expect(expectRefusal(await addSystemMembers({ ...add, expectedSymbols, idempotencyKey: newId() }))).toBe("equipment_changed");
  });

  it("replays creation without creating a second system", async () => {
    const input = { name: "Water", kind: "water", idempotencyKey: "create-water" };
    const result = unwrap(await upsertSystem(input));
    expect(unwrap(await upsertSystem(input))).toEqual(result);
    expect(world.handle.db.select().from(system).all()).toHaveLength(1);
  });

  it("confirms a committed House group after a failed refresh, even after later edits and cleanup", async () => {
    const { db } = world.handle;
    const { a, b, review } = houseReview();
    const input = {
      expectedAccountId: world.user.id, idempotencyKey: newId(), expectedHouseGroup: review,
      name: "Sensors", kind: "other", members: [{ assetId: a }, { assetId: b, role: "Backup" }],
      locationIds: [world.locationId],
    };
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
    expect(expectRefusal(await upsertSystem(input))).toBe("internal");
    const saved = db.select().from(system).get()!;
    const systemId = saved.id;
    const receipt = db.select().from(idempotencyKey).get()!;
    expect(receipt.key.startsWith(SYSTEM_SAVE_RECEIPT_PREFIX)).toBe(true);
    expect(readMembers(systemId)).toHaveLength(2);
    const changed = { ok: false, error: "system_request_conflict", details: { systemId } };
    for (const patch of [
      { name: "Different" }, { members: [{ assetId: b }] }, { locationIds: [] }, { expectedHouseGroup: undefined },
    ]) expect(await upsertSystem({ ...input, ...patch })).toMatchObject(changed);
    expect(await addSystemMembers({
      systemId, assetIds: [b], expectedAccountId: world.user.id, idempotencyKey: input.idempotencyKey,
    })).toMatchObject(changed);
    for (const key of [receipt.key, receipt.key.toUpperCase()]) {
      expect(expectRefusal(await upsertSystem({ name: "Test", kind: "other", idempotencyKey: key }))).toBe("invalid_request");
      expect(expectRefusal(await addSystemMembers({ systemId, assetIds: [a], idempotencyKey: key }))).toBe("invalid_request");
    }

    const edit = {
      systemId, name: "Renamed", kind: "other", members: [{ assetId: b }], idempotencyKey: newId(),
      expectedAccountId: world.user.id, expected: { updatedAtMs: saved.updatedAtMs, memberAssetIds: [a, b] },
    };
    unwrap(await upsertSystem(edit));
    const after = readSystem(systemId);
    const clock = { now: () => receipt.createdAtMs + 2 * 86_400_000 };
    runHousekeeping({ handle: world.handle, clock, checkpoint: false });
    vi.mocked(revalidatePath).mockClear();
    expect(unwrap(await upsertSystem(input))).toEqual({ systemId });
    expect(unwrap(await upsertSystem(edit))).toEqual({ systemId });
    expect(revalidatePath).toHaveBeenCalledWith("/equipment/systems");
    expect(db.select().from(system).all()).toEqual([after]);
    expect(readMembers(systemId)).toEqual([{ systemId, assetId: b, role: "Backup" }]);
    expect(db.select().from(systemLocation).all()).toEqual([]);
    expect(db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all()).toHaveLength(1);
  });

  it("binds system saves to the original account before lookup and isolates the same key across accounts", async () => {
    const { db } = world.handle;
    const peer = seedUser(world.handle, { username: "other", name: "Other" });
    const input = { name: "Lighting", kind: "electrical", idempotencyKey: newId(), expectedAccountId: world.user.id };
    expect(expectRefusal(await upsertSystem({ ...input, idempotencyKey: undefined }))).toBe("invalid_request");
    mocks.userId.current = peer.id;
    expect(expectRefusal(await upsertSystem(input))).toBe("account_changed");
    expect(db.select().from(system).all()).toHaveLength(0);
    mocks.userId.current = world.user.id;
    const results = await Promise.all([upsertSystem(input), upsertSystem(input)]);
    const saved = unwrap(results[0]);
    expect(unwrap(results[1])).toEqual(saved);
    mocks.userId.current = peer.id;
    expect(expectRefusal(await upsertSystem(input))).toBe("account_changed");
    expect(unwrap(await upsertSystem({ ...input, expectedAccountId: peer.id, name: "Network" }))).not.toEqual(saved);
    expect(db.select().from(system).all()).toHaveLength(2);
  });

  it("confirms the original additions without restoring members removed after the save", async () => {
    const { db } = world.handle;
    const current = { name: "Heating", kind: "heating" };
    const { systemId } = unwrap(await upsertSystem(current));
    const unit = seedAsset(world);
    const input = {
      systemId, expectedTarget: current, assetIds: [unit], idempotencyKey: newId(), expectedAccountId: world.user.id,
    };
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
    expect(expectRefusal(await addSystemMembers(input))).toBe("internal");
    expect(readMembers(systemId)).toEqual([{ systemId, assetId: unit, role: null }]);
    const unchanged = { ...input, idempotencyKey: newId() };
    expect(unwrap(await addSystemMembers(unchanged))).toEqual({ systemId, addedCount: 0 });
    unwrap(await upsertSystem({ ...current, systemId, name: "Updated" }));
    mocks.userId.current = seedUser(world.handle, { username: "peer", name: "Peer" }).id;
    expect(expectRefusal(await addSystemMembers(input))).toBe("account_changed");
    mocks.userId.current = world.user.id;
    expect(unwrap(await addSystemMembers(input))).toEqual({ systemId, addedCount: 1 });
    expect(unwrap(await addSystemMembers(unchanged))).toEqual({ systemId, addedCount: 0 });
    expect(await addSystemMembers({ ...input, assetIds: [newId()] })).toMatchObject({
      ok: false, error: "system_request_conflict", details: { systemId },
    });
    expect(db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all()).toHaveLength(1);
    expect(readMembers(systemId)).toEqual([]);
  });

  it("rolls back system changes and membership if the confirmation receipt cannot be written", async () => {
    const { db, sqlite } = world.handle;
    const unit = seedAsset(world);
    const { systemId } = unwrap(await upsertSystem({ name: "Water", kind: "water" }));
    const initial = readSystem(systemId);
    const audit = db.select().from(auditLog).all();
    const request = { expectedAccountId: world.user.id, idempotencyKey: newId() };
    const add = { ...request, systemId, assetIds: [unit] };
    sqlite.exec("CREATE TEMP TRIGGER fail_system_receipt BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
    expect(expectRefusal(await upsertSystem({
      ...request, name: "Hot water", kind: "water", members: [{ assetId: unit }], locationIds: [world.locationId],
    }))).toBe("internal");
    expect(expectRefusal(await addSystemMembers(add))).toBe("internal");
    expect(db.select().from(system).all()).toEqual([initial]);
    expect(db.select().from(systemAsset).all()).toEqual([]);
    expect(db.select().from(systemLocation).all()).toEqual([]);
    expect(db.select().from(auditLog).all()).toEqual(audit);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
    sqlite.exec("DROP TRIGGER fail_system_receipt");
    expect(unwrap(await addSystemMembers(add))).toEqual({ systemId, addedCount: 1 });
  });

  it("retains roles and historical members on edit and clears a role only when requested", async () => {
    const assetId = seedAsset(world);
    const details = { name: "Heating", kind: "heating" };
    const { systemId } = unwrap(await upsertSystem({
      ...details, members: [{ assetId, role: "primary" }],
    }));
    writeTx(world.handle.db, (tx) => {
      tx.update(asset).set({ status: "retired" }).where(eq(asset.id, assetId)).run();
    });
    const expected = { updatedAtMs: readSystem(systemId).updatedAtMs, memberAssetIds: [assetId] };
    unwrap(await upsertSystem({ ...details, systemId, expected, name: "Heat", members: [{ assetId }] }));
    expect(readMembers(systemId)).toEqual([{ systemId, assetId, role: "primary" }]);
    unwrap(await upsertSystem({ ...details, systemId, members: [{ assetId, role: null }] }));
    expect(readMembers(systemId)).toEqual([{ systemId, assetId, role: null }]);
  });

  it("refuses a stale edit on either membership or details without undoing newer changes", async () => {
    const a = seedAsset(world);
    const b = seedAsset(world);
    const details = { name: "Heating", kind: "heating" };
    const { systemId } = unwrap(await upsertSystem({ ...details, members: [{ assetId: a }] }));
    const updatedAtMs = readSystem(systemId).updatedAtMs;
    const edit = { ...details, systemId, name: "New name", members: [{ assetId: a }] };
    // Another writer changed the membership but left the system timestamp untouched.
    writeTx(world.handle.db, (tx) => {
      tx.update(systemAsset).set({ assetId: b }).where(eq(systemAsset.systemId, systemId)).run();
    });
    expect(expectRefusal(await upsertSystem({
      ...edit, expected: { updatedAtMs, memberAssetIds: [a] },
    }))).toBe("system_changed");
    const expected = { updatedAtMs, memberAssetIds: [b] };
    unwrap(await upsertSystem({ ...details, systemId, name: "Changed", members: [{ assetId: b }] }));
    expect(expectRefusal(await upsertSystem({ ...edit, expected }))).toBe("system_changed");
    expect(readSystem(systemId).name).toBe("Changed");
    expect(readMembers(systemId)).toEqual([{ systemId, assetId: b, role: null }]);
  });

  it("adds only new links, preserves role and coverage, and audits once even on retry", async () => {
    const a = seedAsset(world);
    const b = seedAsset(world, { status: "planned" });
    const { systemId } = unwrap(await upsertSystem({
      name: "Ventilation", kind: "ventilation", description: "Roof fans",
      members: [{ assetId: a, role: "extract" }], locationIds: [world.locationId],
    }));
    const before = readSystem(systemId);
    const input = { systemId, assetIds: [a, b], idempotencyKey: "add-extract" };
    const result = unwrap(await addSystemMembers(input));
    expect(result).toEqual({ systemId, addedCount: 1 });
    expect(unwrap(await addSystemMembers(input))).toEqual(result);
    expect(unwrap(await addSystemMembers({ ...input, idempotencyKey: "already-linked" })).addedCount).toBe(0);
    expect(readMembers(systemId)).toEqual(expect.arrayContaining([
      { systemId, assetId: a, role: "extract" },
      { systemId, assetId: b, role: null },
    ]));
    expect(readSystem(systemId)).toMatchObject({ name: "Ventilation", description: "Roof fans" });
    expect(readSystem(systemId).updatedAtMs).toBeGreaterThan(before.updatedAtMs);
    expect(world.handle.db.select().from(systemLocation).where(eq(systemLocation.systemId, systemId)).all())
      .toEqual([{ systemId, locationId: world.locationId }]);
    const audits = world.handle.db.select().from(auditLog)
      .where(and(eq(auditLog.entityId, systemId), eq(auditLog.action, "updated"))).all();
    expect(audits).toMatchObject([{ requestId: input.idempotencyKey }]);
  });

  it("rejects unavailable equipment atomically in the editor and list", async () => {
    const a = seedAsset(world);
    const old = seedAsset(world);
    writeTx(world.handle.db, (tx) => {
      tx.update(asset).set({ replacedByAssetId: a }).where(eq(asset.id, old)).run();
    });
    const details = { name: "Heating", kind: "heating" };
    const { systemId } = unwrap(await upsertSystem(details));
    for (const assetId of [old, seedAsset(world, { status: "removed" }), newId()]) {
      expect(expectRefusal(await addSystemMembers({
        systemId, assetIds: [a, assetId], idempotencyKey: newId(),
      }))).toBe("equipment_changed");
      expect(expectRefusal(await upsertSystem({
        ...details, systemId, members: [{ assetId: a }, { assetId }],
      }))).toBe("equipment_changed");
    }
    expect(readMembers(systemId)).toEqual([]);
  });

  it("rejects inactive systems, missing systems, duplicates and over-capacity additions", async () => {
    const { systemId } = unwrap(await upsertSystem({
      name: "Water", kind: "water", status: "decommissioned",
    }));
    const a = seedAsset(world);
    const input = { systemId, assetIds: [a], idempotencyKey: "add-to-water" };
    expect(expectRefusal(await addSystemMembers(input))).toBe("system_changed");
    expect(expectRefusal(await addSystemMembers({ ...input, systemId: newId() }))).toBe("system_changed");
    expect(expectRefusal(await addSystemMembers({ ...input, assetIds: [a, a] }))).toBe("invalid_request");
    const assetIds = Array.from({ length: SYSTEM_MEMBER_LIMIT }, () => seedAsset(world));
    unwrap(await upsertSystem({ systemId, name: "Water", kind: "water", members: [{ assetId: a }] }));
    expect(expectRefusal(await addSystemMembers({ ...input, assetIds }))).toBe("system_full");
    expect(readMembers(systemId)).toEqual([{ systemId, assetId: a, role: null }]);
    const atLimit = unwrap(await addSystemMembers({ ...input, assetIds: [a, ...assetIds.slice(1)] }));
    expect(atLimit.addedCount).toBe(SYSTEM_MEMBER_LIMIT - 1);
    expect(readMembers(systemId)).toHaveLength(SYSTEM_MEMBER_LIMIT);
    expect(expectRefusal(await createEquipment({
      name: "One more", category: "plumbing", systemIds: [systemId],
    }))).toBe("equipment_details_unavailable");
    expect(world.handle.db.select().from(asset).where(eq(asset.name, "One more")).all()).toEqual([]);
  });

  it("creates a system with members and the rooms it reaches", async () => {
    const a = seedAsset(world, { name: "Air handling unit" });
    const b = seedAsset(world, { name: "Extract fan" });
    const { systemId } = unwrap(
      await upsertSystem({
        name: "Whole-house ventilation",
        kind: "ventilation",
        members: [{ assetId: a }, { assetId: b, role: "extract" }],
        locationIds: [world.locationId, world.propertyId],
      }),
    );
    expect(
      world.handle.db.select().from(systemAsset).where(eq(systemAsset.systemId, systemId)).all(),
    ).toHaveLength(2);
  });

  it("replaces membership wholesale rather than merging", async () => {
    const a = seedAsset(world, { name: "A" });
    const b = seedAsset(world, { name: "B" });
    const { systemId } = unwrap(
      await upsertSystem({ name: "Water", kind: "water", members: [{ assetId: a }] }),
    );
    unwrap(
      await upsertSystem({ systemId, name: "Water", kind: "water", members: [{ assetId: b }] }),
    );
    const members = world.handle.db
      .select()
      .from(systemAsset)
      .where(eq(systemAsset.systemId, systemId))
      .all();
    expect(members.map((member) => member.assetId)).toEqual([b]);
  });

  it("refuses a unit listed twice", async () => {
    const a = seedAsset(world);
    expect(
      expectRefusal(
        await upsertSystem({
          name: "Duplicated",
          kind: "other",
          members: [{ assetId: a }, { assetId: a }],
        }),
      ),
    ).toBe("duplicate_member");
  });

  it("requires the original account, system version and exact child IDs before deleting a system", async () => {
    const db = world.handle.db;
    const a = seedAsset(world);
    const b = seedAsset(world);
    const { systemId } = unwrap(await upsertSystem({
      name: "Heat", kind: "heating", members: [{ assetId: a }], locationIds: [world.locationId],
    }));
    const review = deleteReview(systemId);
    expect(expectRefusal(await deleteSystem({ systemId }))).toBe("invalid_request");
    expect(expectRefusal(await deleteSystem({ ...review, expectedAccountId: newId() }))).toBe("account_changed");
    for (const patch of [{ memberAssetIds: [a, a] }, { locationIds: undefined }, { locationIds: [world.locationId, world.locationId] }]) {
      expect(expectRefusal(await deleteSystem({ ...review, expected: { ...review.expected, ...patch } }))).toBe("invalid_request");
    }

    // Same count and date, different equipment.
    writeTx(db, tx => tx.update(systemAsset).set({ assetId: b }).where(eq(systemAsset.systemId, systemId)).run());
    expect(expectRefusal(await deleteSystem(review))).toBe("system_changed");
    const latest = deleteReview(systemId);
    writeTx(db, tx => tx.update(systemLocation).set({ locationId: world.propertyId })
      .where(eq(systemLocation.systemId, systemId)).run());
    expect(expectRefusal(await deleteSystem(latest))).toBe("system_changed");
    expect(expectRefusal(await upsertSystem({
      ...latest, name: "New name", kind: "heating", members: [{ assetId: b }], idempotencyKey: newId(),
    }))).toBe("system_changed");
    expect(readSystem(systemId).name).toBe("Heat");

    const renamed = deleteReview(systemId);
    unwrap(await upsertSystem({
      ...renamed, name: "Heating", kind: "heating", members: [{ assetId: b }], locationIds: [world.propertyId],
      idempotencyKey: newId(),
    }));
    expect(expectRefusal(await deleteSystem(renamed))).toBe("system_changed");
    expect(readSystem(systemId).name).toBe("Heating");
    expect(readMembers(systemId)).toEqual([{ systemId, assetId: b, role: null }]);
    expect(deleteReview(systemId).expected.locationIds).toEqual([world.propertyId]);
    expect(db.select().from(auditLog).where(and(eq(auditLog.entityId, systemId), eq(auditLog.action, "deleted"))).all()).toEqual([]);
  });

  it("refuses to delete a system that scheduled work points at", async () => {
    const { systemId } = unwrap(await upsertSystem({ name: "Heating", kind: "heating" }));
    writeTx(world.handle.db, (tx) => {
      tx.insert(maintenancePlan)
        .values({
          id: newId(),
          title: "Bleed the radiators",
          systemId,
          scheduleKind: "fixed_calendar",
          recurrenceJson: '{"v":1,"kind":"fixed_yearly","month":10,"dayOfMonth":1}',
          assignmentMode: "shared",
          status: "active",
          createdAtMs: nowMs(),
          updatedAtMs: nowMs(),
        })
        .run();
    });
    expect(expectRefusal(await deleteSystem(deleteReview(systemId)))).toBe("system_has_plans");
  });

  it("keeps a system that has one-off work even after the task is closed", async () => {
    const { systemId } = unwrap(await upsertSystem({ name: "Heating", kind: "heating" }));
    const at = nowMs();
    writeTx(world.handle.db, (tx) => {
      tx.insert(maintenanceOccurrence).values({
        id: newId(), source: "manual", systemId, title: "Check valves", status: "skipped",
        dueDate: "2026-09-01", originalDueDate: "2026-09-01", assignmentMode: "shared",
        createdAtMs: at, updatedAtMs: at, closedAtMs: at,
      }).run();
    });
    expect(expectRefusal(await deleteSystem(deleteReview(systemId)))).toBe("system_has_work");
    expect(readSystem(systemId).name).toBe("Heating");
  });

  it("keeps historical routes linked until explicitly unlinked", async () => {
    const { systemId } = unwrap(await upsertSystem({ name: "Water", kind: "water" }));
    const db = world.handle.db;
    writeTx(db, tx => {
      tx.insert(modelRevision).values({
        id: "rev", modelId: "fixture", contentHash: "fixture", status: "current", schemaVersion: "1.0",
        generatedAtMs: 1, importedAtMs: 1, coordinateSystemJson: "{}", nodeCount: 1,
      }).run();
      tx.insert(infraRoute).values({
        id: "run", name: "Old pipe", modelRevisionId: "rev", medium: "cold_water", systemId,
        lifecycle: "removed", removedOn: "2025-01-01", createdAtMs: 1, updatedAtMs: 1,
      }).run();
    });
    expect(expectRefusal(await deleteSystem(deleteReview(systemId)))).toBe("system_has_routes");
    expect(db.select().from(infraRoute).get()?.systemId).toBe(systemId);
    writeTx(db, tx => tx.update(infraRoute).set({ systemId: null }).where(eq(infraRoute.id, "run")).run());
    unwrap(await deleteSystem(deleteReview(systemId)));
    expect(db.select().from(infraRoute).get()?.name).toBe("Old pipe");
  });

  it("refuses to orphan a project link when deleting a system", async () => {
    const { systemId } = unwrap(await upsertSystem({ name: "Water", kind: "water" }));
    const projectId = newId();
    writeTx(world.handle.db, tx => {
      tx.insert(project).values({
        id: projectId, name: "Repairs", kind: "renovation", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      tx.insert(projectLink).values({ id: newId(), projectId, entityKind: "system", entityId: systemId }).run();
    });
    expect(expectRefusal(await deleteSystem(deleteReview(systemId)))).toBe("system_has_projects");
    expect(readSystem(systemId).name).toBe("Water");
  });

  it("deletes a system with a fresh session without touching its members", async () => {
    const a = seedAsset(world);
    const b = seedAsset(world);
    const { systemId } = unwrap(
      await upsertSystem({ name: "Networking", kind: "networking", members: [{ assetId: a }, { assetId: b }],
        locationIds: [world.locationId, world.propertyId] }),
    );
    const review = deleteReview(systemId);
    review.expected.memberAssetIds.reverse();
    review.expected.locationIds.reverse();
    unwrap(await deleteSystem(review));
    expect(mocks.freshSessionCalls.current).toBe(1);
    expect(world.handle.db.select().from(system).where(eq(system.id, systemId)).all()).toEqual([]);
    expect(world.handle.db.select().from(asset).where(eq(asset.id, a)).all()).toHaveLength(1);
    expect(world.handle.db.select().from(asset).where(eq(asset.id, b)).all()).toHaveLength(1);
  });
});


describe("device and entity role compatibility", () => {
  it("lets a primary entity take over the imported device primary slot", async () => {
    const { deviceId, registryId } = seedHaDevice();
    const { assetId } = unwrap(await createEquipment({ name: "Motion sensor", category: "safety", haDeviceId: deviceId }));
    unwrap(await linkHaEntity({ assetId, registryId, role: "primary" }));
    const links = world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all();
    expect(links).toHaveLength(2);
    expect(links.find((link) => link.linkKind === "device")?.role).toBe("status");
    expect(links.find((link) => link.linkKind === "entity")?.role).toBe("primary");
  });

  it("keeps a device primary when the picker did not explicitly review that link", async () => {
    const { deviceId, registryId } = seedHaDevice();
    const { assetId } = unwrap(await createEquipment({ name: "Fixture motion", category: "safety", haDeviceId: deviceId }));
    const current = world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).get()!;
    const choice = { assetId, registryId, role: "primary", expectedAccountId: world.user.id };
    expect(expectRefusal(await linkHaEntity(choice))).toBe("ha_device_primary_changed");
    expect(expectRefusal(await linkHaEntity({ ...choice, replaceDevicePrimaryId: "previous-device-link" }))).toBe("ha_device_primary_changed");
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all()).toMatchObject([{ id: current.id, role: "primary" }]);
    unwrap(await linkHaEntity({ ...choice, replaceDevicePrimaryId: current.id }));
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.id, current.id)).get()?.role).toBe("status");
  });

  it("creates equipment with both a device and primary entity in one transaction", async () => {
    const { deviceId, registryId } = seedHaDevice();
    const { assetId } = unwrap(await createEquipment({ name: "Motion sensor", category: "safety", haDeviceId: deviceId,
      haEntityLinks: [{ registryId, role: "primary" }] }));
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all()).toHaveLength(2);
  });

  it("reports duplicate entities and occupied roles without changing existing links", async () => {
    const first = seedHaDevice();
    const second = seedHaDevice();
    const assetId = seedAsset(world);
    unwrap(await linkHaEntity({ assetId, registryId: first.registryId, role: "primary" }));
    expect(expectRefusal(await linkHaEntity({ assetId, registryId: first.registryId, role: "status" }))).toBe("entity_already_linked");
    expect(expectRefusal(await linkHaEntity({ assetId, registryId: second.registryId, role: "primary" }))).toBe("ha_role_taken");
    expect(world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all()).toHaveLength(1);
  });
});


describe("reminder rule entity picker", () => {
  function get(query: string, account: string | null = world.user.id) {
    return ruleEntities(new Request("http://localhost/api/ha/rule-entities?" + query, {
      headers: account === null ? {} : { "x-vh-account": account },
    }), { params: Promise.resolve({}) });
  }

  it("searches the full registry and pages the worker's battery readings independently", async () => {
    const { db } = world.handle;
    const batteries = Array.from({ length: 21 }, () => seedHaDevice());
    const target = batteries[20]!;
    const other = seedHaDevice();
    writeTx(db, tx => {
      tx.insert(haEntity).values(Array.from({ length: 401 }, (_, n) => ({
        registryId: "early-" + n, entityId: "sensor.aaa_" + n, domain: "sensor", firstSeenMs: 1, lastSeenMs: 1,
      }))).run();
      tx.insert(haArea).values({ areaId: "bench", name: "Workshop", lastSeenMs: 1 }).run();
      for (const { deviceId, registryId } of batteries) {
        tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, deviceId)).run();
      }
      tx.update(haDevice).set({ areaId: "bench", nameByUser: "East window" })
        .where(eq(haDevice.deviceId, target.deviceId)).run();
      tx.update(haEntity).set({ entityId: "sensor.zzz_charge" }).where(eq(haEntity.registryId, target.registryId)).run();
      tx.insert(haEntityRename).values({ id: newId(), registryId: target.registryId, oldEntityId: target.entityId,
        newEntityId: "sensor.zzz_charge", source: "event", detectedAtMs: 1 }).run();
      tx.insert(haEntityState).values({ registryId: target.registryId, entityId: "sensor.zzz_charge", state: "unavailable",
        lastUpdatedMs: 1, observedAtMs: 1, lastChangedMs: 1, attributesJson: JSON.stringify({ friendly_name: "Välianturi" }) }).run();
    });

    expect(listLinkableEntities(db, { limit: 400 }).entities.some(r => r.registryId === target.registryId)).toBe(false);
    const read = async (query: string): Promise<{ entities: { registryId: string }[]; hasMore: boolean }> => {
      const response = await get(query);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      return response.json();
    };
    const first = await read("battery=1");
    const second = await read("battery=1&page=2");
    expect(first.hasMore).toBe(true);
    expect(first.entities).toHaveLength(20);
    expect(second).toMatchObject({ hasMore: false, entities: [{
      registryId: target.registryId, name: "Välianturi", canonicalBattery: true, state: "unavailable",
    }] });
    expect([...first.entities, ...second.entities].map(row => row.registryId).sort())
      .toEqual(readCanonicalBatteryStates(db).map(row => row.registryId).sort());
    expect(await read("battery=1&q=valianturi+east+workshop")).toEqual(second);
    expect(await read("battery=1&q=" + target.entityId)).toMatchObject({
      entities: [{ registryId: target.registryId, previousAddress: target.entityId }],
    });
    expect(await read("battery=1&q=" + other.entityId)).toEqual({ entities: [], hasMore: false });
    expect(await read("battery=0&q=" + other.entityId)).toMatchObject({
      entities: [{ registryId: other.registryId, canonicalBattery: false }],
    });
  });

  it("checks the active account and rejects invalid search parameters", async () => {
    for (const query of ["page=0", "page=1.5", "page=1000001", "battery=false", "q=" + "a".repeat(161)]) {
      expect((await get(query)).status).toBe(400);
    }
    expect((await get("", null)).status).toBe(403);
    expect((await get("", "another-account")).status).toBe(403);
    mocks.userId.current = null;
    expect((await get("")).status).toBe(401);
  });
});

describe("equipment entity picker", () => {
  it("shows the destination and every other active unit sharing a reading only to the current account", async () => {
    const { db } = world.handle;
    const destination = seedAsset(world, { name: "Garage controller" });
    const { registryId, entityId } = seedHaDevice();
    for (const [name, linkState] of [
      ["West probe", "active"], ["East probe", "renamed"], ["Former probe", "retired"],
    ] as const) {
      const assetId = seedAsset(world, { name });
      const { linkId } = unwrap(await linkHaEntity({ assetId, registryId, role: "status" }));
      writeTx(db, tx => tx.update(assetHaLink).set({ linkState }).where(eq(assetHaLink.id, linkId)).run());
    }

    const get = (account = world.user.id, assetId = destination, query = entityId) =>
      readingChoices(new Request(`http://localhost/api/equipment/${assetId}/ha-entities?q=${encodeURIComponent(query)}`,
        { headers: { "x-vh-account": account } }), { params: Promise.resolve({ assetId }) });
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const result = await response.json();
    expect(result).toMatchObject({
      equipment: "Garage controller", location: "Autotalli", hasMore: false,
      entities: [{ registryId, linkedAssetName: "East probe, West probe" }],
    });
    expect(JSON.stringify(result)).not.toContain(destination);
    expect(await (await get(world.user.id, destination, "no-such-reading")).json()).toEqual({
      equipment: "Garage controller", location: "Autotalli", entities: [], hasMore: false,
    });
    unwrap(await linkHaEntity({ assetId: destination, registryId, role: "status" }));
    expect(await (await get()).json()).toMatchObject({ entities: [{ linkedAssetName: "East probe, West probe" }] });
    expect(listLinkableEntities(db).entities[0]?.linkedAssetName).toBe("East probe, Garage controller, West probe");
    expect((await get("another-account")).status).toBe(403);
    expect((await get(world.user.id, seedAsset(world, { status: "retired" }))).status).toBe(404);
    mocks.userId.current = null;
    expect((await get()).status).toBe(401);
  });

  it("keeps an address-like equipment name from matching the wrong device in the registry", async () => {
    const { db } = world.handle;
    const wanted = seedHaDevice(), other = seedHaDevice();
    const assetId = seedAsset(world, { name: "Meter sensor.former sensor.room_2" });
    unwrap(await linkHaEntity({ assetId, registryId: other.registryId, role: "status" }));
    writeTx(db, tx => {
      tx.update(haEntity).set({ entityId: "sensor.room" }).where(eq(haEntity.registryId, wanted.registryId)).run();
      tx.insert(haEntityRename).values({ id: newId(), registryId: wanted.registryId, oldEntityId: "sensor.former",
        newEntityId: "sensor.room", source: "event", detectedAtMs: 1 }).run();
    });
    const find = (query: string) => browseRegistry(db, { query, includeHidden: false }).groups
      .flatMap(floor => floor.areas.flatMap(area => area.devices));
    expect(find("Meter")).toMatchObject([{ deviceId: other.deviceId }]);
    expect(find("sensor.roo")).toEqual([]);
    expect(find("sensor.room")).toMatchObject([{ deviceId: wanted.deviceId, matchedReading: "sensor.room" }]);
    expect(find("sensor.former")).toMatchObject([
      { deviceId: wanted.deviceId, matchedReading: "sensor.room · Previously sensor.former" },
    ]);
    writeTx(db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, wanted.registryId)).run());
    expect(find("sensor.room")).toEqual([]);
    expect(find("sensor.former")).toEqual([]);
  });

  it("finds the exact reading and its current device before any similar name, including after a rename", async () => {
    const { db } = world.handle;
    const assetId = seedAsset(world);
    const target = linkTarget(db, assetId)!;
    const missing = seedHaDevice(), wanted = seedHaDevice(), other = seedHaDevice();
    const { linkId } = unwrap(await linkHaEntity({ assetId, registryId: missing.registryId, role: "primary" }));
    const address = "sensor.room", old = "sensor.former";
    writeTx(db, tx => {
      tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.id, linkId)).run();
      tx.update(haEntity).set({ entityId: address }).where(eq(haEntity.registryId, wanted.registryId)).run();
      tx.update(haEntity).set({ entityId: address + "_2", name: old + "_other" }).where(eq(haEntity.registryId, other.registryId)).run();
      tx.insert(haEntityRename).values({ id: newId(), registryId: wanted.registryId, oldEntityId: old, newEntityId: address,
        source: "event", detectedAtMs: 1 }).run();
    });
    const source = missingRepairSource(db, assetId, linkId)!;
    function inspect(query: string) {
      return {
        registry: browseRegistry(db, { query, includeHidden: false, hideDead: false }).groups.flatMap(f => f.areas.flatMap(a => a.devices)),
        devices: equipmentDeviceChoices(db, target, { query }).devices,
        entities: listLinkableEntities(db, { query, assetId }).entities,
        repairs: readRepairChoices(db, source, { query }).options,
      };
    }
    for (const query of [old, address.toUpperCase()]) {
      const match = inspect(query);
      expect(match.registry.map(r => r.deviceId)).toEqual([wanted.deviceId]);
      expect(match.devices.map(r => r.id)).toEqual([wanted.deviceId]);
      expect(match.entities.map(r => r.registryId)).toEqual([wanted.registryId]);
      expect(match.repairs.map(r => r.id)).toEqual([wanted.registryId]);
      expect(match.repairs[0]!.reviewKey).toBe(readRepairChoices(db, source, { selectedId: wanted.registryId }).options[0]!.reviewKey);
      expect(match.devices[0]!.reviewKey).toBe(equipmentDeviceChoices(db, target, { deviceId: wanted.deviceId }).devices[0]!.reviewKey);
    }
    expect(inspect(old).entities[0]!.previousAddress).toBe(old);
    expect(inspect(old).registry[0]!.matchedReading).toContain("Previously sensor.former");
    expect(inspect(old).devices[0]!.reasons[0]).toContain("Previously sensor.former");
    const noMatch = { registry: [], devices: [], entities: [], repairs: [] };
    writeTx(db, tx => {
      tx.insert(haEntityRename).values({ id: newId(), registryId: other.registryId, oldEntityId: "sensor.other", newEntityId: old,
        source: "event", detectedAtMs: 2 }).run();
    });
    expect(inspect(old)).toEqual(noMatch);
    writeTx(db, tx => {
      tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, wanted.registryId)).run();
    });
    expect(inspect(address)).toEqual(noMatch);
    writeTx(db, tx => {
      tx.update(haEntity).set({ entityId: old }).where(eq(haEntity.registryId, other.registryId)).run();
    });
    expect(inspect(old).entities.map(row => row.registryId)).toEqual([other.registryId]);
    expect(inspect(old).entities[0]!.previousAddress).toBeUndefined();
  });


  it("searches across the full eligible registry with stable pages and entity area overrides", async () => {
    const { db } = world.handle;
    const target = seedHaDevice();
    const o = seedHaDevice();
    const assetId = seedAsset(world);
    writeTx(db, tx => {
      for (let n = 0; n < 405; n++) {
        const id = "sample_" + String(n).padStart(3, "0");
        tx.insert(haEntity).values({ registryId: id, entityId: "sensor.aaa_" + id, domain: "sensor", firstSeenMs: 1, lastSeenMs: 1 }).run();
      }
      tx.insert(haArea).values([{ areaId: "plant", name: "Plant room", lastSeenMs: 1 }, { areaId: "other", name: "Hall", lastSeenMs: 1 }]).run();
      tx.update(haDevice).set({ nameByUser: "Boiler", areaId: "other", canonicalBatteryEntityId: target.registryId }).where(eq(haDevice.deviceId, target.deviceId)).run();
      tx.update(haEntity).set({ name: "Välianturi", areaId: "plant", entityId: "sensor.zzz_regression" }).where(eq(haEntity.registryId, target.registryId)).run();
    });
    const read = (query: string, offset = 0) => listLinkableEntities(db, { assetId, limit: 20, query, offset });
    expect(listLinkableEntities(db, { assetId, limit: 400 }).entities.some(r => r.registryId === target.registryId)).toBe(false);
    expect(read("sample").truncated).toBe(true);
    expect(read("sample", 20).entities[0]?.registryId).toBe("sample_020");
    expect(read("hall valianturi").entities).toEqual([]);
    const match = read("plant VÄLIANTURI boiler").entities;
    expect(match).toHaveLength(1);
    expect(match[0]).toMatchObject({ registryId: target.registryId, name: "Välianturi", areaName: "Plant room", canonicalBattery: true });
    expect(defaultEquipmentEntityRole(match[0]!, [])).toBe("battery_level");
    expect(defaultEquipmentEntityRole(match[0]!, [{ role: "battery_level", linkKind: "entity" }])).toBe("status");
    expect(defaultEquipmentEntityRole({ ...match[0]!, deviceClass: "voltage" }, [])).toBe("status");
    const occupancy = { ...match[0]!, canonicalBattery: false, domain: "binary_sensor", deviceClass: "occupancy", belongsToDevice: true };
    expect(defaultEquipmentEntityRole(occupancy, [{ role: "primary", linkKind: "device" }])).toBe("status");
    expect(defaultEquipmentEntityRole(occupancy, [])).toBe("primary");
    const submit = { assetId, registryId: target.registryId, role: "status", expectedAccountId: world.user.id, idempotencyKey: "bounded-ha-link-retry" };
    expect(expectRefusal(await linkHaEntity({ ...submit, expectedAccountId: "another-user" }))).toBe("ha_link_account_changed");
    writeTx(db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, target.registryId)).run());
    expect(read("valianturi").entities).toEqual([]);
    expect(expectRefusal(await linkHaEntity(submit))).toBe("ha_entity_unavailable");
    writeTx(db, tx => tx.update(haEntity).set({ hiddenBy: null }).where(eq(haEntity.registryId, target.registryId)).run());
    expect(unwrap(await linkHaEntity(submit))).toEqual(unwrap(await linkHaEntity(submit)));
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all()).toMatchObject([{ haEntityRegistryId: target.registryId }]);
    expect(read(o.entityId).entities[0]?.registryId).toBe(o.registryId);
  });

  it("prioritizes the linked device before limiting and filters hidden rows before limiting", async () => {
    const unrelated = seedHaDevice();
    const own = seedHaDevice();
    const hidden = seedHaDevice();
    writeTx(world.handle.db, (tx) => {
      tx.update(haEntity).set({ entityId: "sensor.aaa_hidden", hiddenBy: "user" }).where(eq(haEntity.registryId, hidden.registryId)).run();
      tx.update(haEntity).set({ entityId: "sensor.bbb_unrelated" }).where(eq(haEntity.registryId, unrelated.registryId)).run();
      tx.update(haEntity).set({ entityId: "sensor.zzz_own" }).where(eq(haEntity.registryId, own.registryId)).run();
    });
    const { assetId } = unwrap(await createEquipment({ name: "Own device", category: "other", haDeviceId: own.deviceId }));
    const result = listLinkableEntities(world.handle.db, { assetId, limit: 1 });
    expect(result.truncated).toBe(true);
    expect(result.entities.map((row) => row.registryId)).toEqual([own.registryId]);
    expect(result.entities[0]?.belongsToDevice).toBe(true);
    expect(listLinkableEntities(world.handle.db, { limit: 1 }).entities[0]?.registryId).toBe(unrelated.registryId);
  });
});

describe("equipment trash", () => {
  it("permanently deletes an unused out-of-service record and its owned setup rows", async () => {
    const assetId = seedAsset(world, { name: "Accidental import" });
    const partId = seedPart(world);
    const { registryId } = seedHaDevice();
    const { systemId } = unwrap(
      await upsertSystem({ name: "Temporary", kind: "other", members: [{ assetId }] }),
    );
    unwrap(await linkHaEntity({ assetId, registryId, role: "battery_level" }));
    unwrap(
      await setConsumables({
        assetId,
        consumables: [{ partId, role: "battery", qtyMilli: 1000 }],
      }),
    );
    unwrap(
      await bulkRemoveEquipment({
        assetIds: [assetId],
        idempotencyKey: "remove-before-delete",
      }),
    );

    unwrap(
      await permanentlyDeleteEquipment({
        assetIds: [assetId],
        idempotencyKey: "permanent-delete-unused",
      }),
    );

    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).all()).toEqual([]);
    expect(
      world.handle.db.select().from(assetHaLink).where(eq(assetHaLink.assetId, assetId)).all(),
    ).toEqual([]);
    expect(
      world.handle.db.select().from(assetConsumable).where(eq(assetConsumable.assetId, assetId)).all(),
    ).toEqual([]);
    expect(
      world.handle.db.select().from(systemAsset).where(eq(systemAsset.systemId, systemId)).all(),
    ).toEqual([]);
    expect(
      world.handle.db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.entityId, assetId), eq(auditLog.action, "permanently_deleted")))
        .all(),
    ).toHaveLength(1);
    expect(mocks.freshSessionCalls.current).toBeGreaterThan(0);
  });

  it("refuses permanent deletion when maintenance history depends on the record", async () => {
    const assetId = seedAsset(world, { name: "Serviced unit" });
    unwrap(
      await bulkRemoveEquipment({
        assetIds: [assetId],
        idempotencyKey: "remove-serviced-unit",
      }),
    );
    writeTx(world.handle.db, (tx) => {
      tx.insert(maintenancePlan)
        .values({
          id: newId(),
          title: "Keep this history",
          assetId,
          scheduleKind: "one_off",
          recurrenceJson: '{"v":1,"kind":"one_off"}',
          assignmentMode: "shared",
          status: "cancelled",
          createdAtMs: nowMs(),
          updatedAtMs: nowMs(),
        })
        .run();
    });

    const trash = listTrashEquipment(world.handle.db, {
      nowMs: nowMs(),
      batteryThresholdPct: 20,
      batteryStaleHours: 24,
    });
    expect(trash.blockers[assetId]).toBe("Has a maintenance plan");

    expect(
      expectRefusal(
        await permanentlyDeleteEquipment({
          assetIds: [assetId],
          idempotencyKey: "refuse-delete-history",
        }),
      ),
    ).toBe("equipment_not_deletable");
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).all()).toHaveLength(1);
  });

  it("preserves an asset referenced only by condition episode history", async () => {
    const assetId = seedAsset(world, { name: "Battery history" });
    const { registryId } = seedHaDevice();
    const ruleId = newId();
    const at = nowMs();
    unwrap(
      await bulkRemoveEquipment({
        assetIds: [assetId],
        idempotencyKey: "remove-condition-history",
      }),
    );
    writeTx(world.handle.db, (tx) => {
      tx.insert(conditionRule)
        .values({
          id: ruleId,
          kind: "low_battery",
          name: "Battery rule",
          scope: "entity",
          haEntityRegistryId: registryId,
          titleTemplate: "Replace battery",
          createdAtMs: at,
          updatedAtMs: at,
        })
        .run();
      tx.insert(conditionEpisode)
        .values({
          id: newId(),
          ruleId,
          haEntityRegistryId: registryId,
          assetId,
          openedAtMs: at,
          openLocalDate: "2026-09-09",
          createdAtMs: at,
        })
        .run();
    });

    expect(
      expectRefusal(
        await permanentlyDeleteEquipment({
          assetIds: [assetId],
          idempotencyKey: "refuse-condition-history",
        }),
      ),
    ).toBe("equipment_not_deletable");
    expect(world.handle.db.select().from(asset).where(eq(asset.id, assetId)).all()).toHaveLength(1);
  });
});

describe("Connect a whole device from the equipment record", () => {
  function prepare() {
    const db = world.handle.db;
    const assetId = seedAsset(world);
    const { deviceId, registryId, entityId } = seedHaDevice();
    writeTx(db, tx => {
      tx.insert(haArea).values({ areaId: "test-area", name: "Räkkihuone", lastSeenMs: 1 }).run();
      tx.insert(locationMapping).values({ id: "fixture-room", locationId: world.locationId, haKind: "area", haId: "test-area",
        source: "confirmed", createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.update(haDevice).set({ name: "Zeta", model: "Sample", areaId: "test-area", identifiersJson: '[["fixture","private-identifier"]]',
        canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, deviceId)).run();
      tx.update(asset).set({ manufacturer: "Ikea", modelName: "Sample" }).where(eq(asset.id, assetId)).run();
      tx.insert(haEntityState).values({ registryId, entityId, state: "unknown", lastUpdatedMs: 1, observedAtMs: 1,
        lastChangedMs: 1, attributesJson: JSON.stringify({ friendly_name: "Garage charge" }) }).run();
      tx.insert(haEntity).values({ registryId: "light-control", deviceId, domain: "light", entityId: "light.beacon",
        firstSeenMs: 1, lastSeenMs: 1 }).run();
    });
    const read = (query = "") => equipmentDeviceChoices(db, linkTarget(db, assetId)!, { query });
    const input = { assetId, deviceId, reviewKey: read().devices[0]!.reviewKey, includeBattery: true,
      expectedAccountId: world.user.id, idempotencyKey: newId() };
    return { db, assetId, deviceId, registryId, input, read };
  }

  it("searches visible readings, ranks confirmed room and model before pagination, and guards private previews", async () => {
    const { read, db, assetId, deviceId } = prepare();
    for (let i = 0; i < 13; i++) seedHaDevice();
    const page = read();
    expect(page.hasMore).toBe(true);
    expect(page.devices[0]).toMatchObject({ id: deviceId, reasons: ["Same area", "Same make and model"],
      role: "primary", controlCount: 1, readingCount: 2, battery: { name: "Garage charge", state: "unknown" } });
    expect(read("rakkihuone garage").devices.map(d => d.id)).toEqual([deviceId]);
    const get = (account: string) => devices(new Request("http://localhost/api/equipment/test/ha-devices?q=beacon",
      { headers: { "x-vh-account": account } }), { params: Promise.resolve({ assetId }) });
    const response = await get(world.user.id);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual(read("beacon"));
    expect(read("beacon").devices[0]?.matchedReading).toMatchObject({ registryId: "light-control", entityId: "light.beacon" });
    expect(JSON.stringify(page)).not.toContain("private-identifier");
    expect((await get("another-account")).status).toBe(403);
    writeTx(db, tx => tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, "light-control")).run());
    expect(read("beacon").devices).toEqual([]);
    mocks.userId.current = null;
    expect((await get(world.user.id)).status).toBe(401);
  });

  it("offers individual readings and controls from a device name, then links only the chosen reading", async () => {
    const { read, db, assetId, deviceId, registryId } = prepare();
    const device = read("Zeta").devices[0]!;
    expect(device.matchedReading).toBeUndefined();
    const charge = device.readings.find(row => row.name === "Garage charge")!;
    expect(charge).toMatchObject({ state: "unknown", unit: "%", single: { registryId, domain: "sensor",
      canonicalBattery: true, deviceClass: "battery", belongsToDevice: false } });
    expect(device.readings.find(row => row.address === "light.beacon")?.single).toMatchObject({
      registryId: "light-control", domain: "light", canonicalBattery: false,
    });
    const input = { assetId, expectedAccountId: world.user.id, role: "battery_level", registryId: charge.single!.registryId,
      fromDevice: { deviceId, reviewKey: device.reviewKey, lookup: charge.address } };
    expect(expectRefusal(await linkHaEntity({ ...input, registryId: "light-control" }))).toBe("ha_device_changed");
    writeTx(db, tx => tx.update(haEntityState).set({ state: "62" }).where(eq(haEntityState.registryId, registryId)).run());
    unwrap(await linkHaEntity(input));
    expect(db.select().from(assetHaLink).all()).toMatchObject([{ haEntityRegistryId: registryId,
      haDeviceId: null, role: "battery_level" }]);
    const next = read("Zeta").devices[0]!;
    expect(next.readings.find(row => row.address === charge.address)?.single).toBeUndefined();
    const light = next.readings.find(row => row.address === "light.beacon")!;
    expect(light.single?.belongsToDevice).toBe(true);
    unwrap(await linkHaEntity({ assetId, expectedAccountId: world.user.id, role: "control", registryId: light.single!.registryId,
      fromDevice: { deviceId, reviewKey: next.reviewKey, lookup: light.address } }));
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.role, "control")).all())
      .toMatchObject([{ haEntityRegistryId: "light-control", haDeviceId: null }]);
    expect(read("Zeta").devices[0]?.readings.some(row => row.single)).toBe(false);
  });

  it("rechecks the device preview before linking an individual control", async () => {
    const { read, db, assetId, deviceId } = prepare();
    const device = read("Zeta").devices[0]!;
    const control = device.readings.find(row => row.address === "light.beacon")!;
    const input = { assetId, expectedAccountId: world.user.id, role: "control", registryId: control.single!.registryId,
      fromDevice: { deviceId, reviewKey: device.reviewKey, lookup: control.address } };
    expect(read(control.address).devices[0]?.matchedReading?.registryId).toBe("light-control");
    writeTx(db, tx => tx.insert(haReview).values({ kind: "entity", registryId: "light-control",
      ignored: true, updatedAtMs: 1, updatedBy: world.user.id }).run());
    expect(read("Zeta").devices[0]?.readings.find(row => row.address === control.address)?.single).toBeUndefined();
    expect(expectRefusal(await linkHaEntity(input))).toBe("ha_device_changed");
    expect(db.select().from(assetHaLink).all()).toHaveLength(0);
  });

  it("pins a matching reading beyond the sample and checks old addresses again before linking only it", async () => {
    const { read, db, assetId, deviceId, registryId } = prepare();
    const lookup = "sensor.former_probe";
    writeTx(db, tx => {
      for (let index = 0; index < 6; index++) tx.insert(haEntity).values({
        deviceId, registryId: `probe-${index}`, entityId: `sensor.probe_${index}`, domain: "sensor",
        firstSeenMs: 1, lastSeenMs: 1,
      }).run();
      tx.insert(haEntityRename).values({ id: newId(), registryId: "probe-5", oldEntityId: lookup,
        newEntityId: "sensor.probe_5", source: "event", detectedAtMs: 1 }).run();
    });
    expect(read("probe").devices[0]?.matchedReading).toBeUndefined();
    expect(read().devices[0]!.readings.map(row => row.address)).not.toContain("sensor.probe_5");
    const result = read(lookup).devices[0]!;
    expect(result.readings[0]?.address).toBe("sensor.probe_5");
    expect(result.readings[0]?.single).toBeUndefined();
    expect(result.readings.slice(1).every(row => row.single)).toBe(true);
    expect(result.reviewKey).toBe(read().devices[0]!.reviewKey);
    expect(result.matchedReading).toMatchObject({ previousAddress: lookup, registryId: "probe-5", entityId: "sensor.probe_5" });
    const fromDevice = { deviceId, reviewKey: result.reviewKey, lookup };
    const input = { assetId, expectedAccountId: world.user.id, role: "status", registryId: "probe-5", fromDevice };
    expect(expectRefusal(await linkHaEntity({ ...input, registryId }))).toBe("ha_device_changed");
    writeTx(db, tx => tx.insert(haEntityRename).values({ id: newId(), registryId, oldEntityId: "sensor.another",
      newEntityId: lookup, source: "event", detectedAtMs: 2 }).run());
    expect(expectRefusal(await linkHaEntity(input))).toBe("ha_device_changed");
    expect(db.select().from(assetHaLink).all()).toHaveLength(0);
    unwrap(await linkHaEntity({ ...input, fromDevice: { ...fromDevice, lookup: "sensor.probe_5" } }));
    expect(db.select().from(assetHaLink).all()).toMatchObject([{ haEntityRegistryId: "probe-5", haDeviceId: null, role: "status" }]);
    expect(read("sensor.probe_5").devices[0]?.matchedReading).toBeUndefined();
  });

  it("links battery and device atomically, accepting normal telemetry changes but never reusing a receipt for a changed selection", async () => {
    const { db, read, registryId, input, deviceId } = prepare();
    expect(expectRefusal(await connectEquipmentDevice({ ...input, expectedAccountId: "different" }))).toBe("ha_link_account_changed");
    writeTx(db, tx => tx.update(haEntityState).set({ state: "52" }).where(eq(haEntityState.registryId, registryId)).run());
    const result = unwrap(await connectEquipmentDevice(input));
    expect(result.batteryLinked).toBe(true);
    expect(unwrap(await connectEquipmentDevice(input))).toEqual(result);
    expect(expectRefusal(await connectEquipmentDevice({ ...input, includeBattery: false }))).toBe("ha_device_changed");
    const rows = db.select().from(assetHaLink).all();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({ role: "primary", haDeviceId: deviceId, id: result.linkId }));
    expect(rows).toContainEqual(expect.objectContaining({ role: "battery_level", haEntityRegistryId: registryId }));
    expect(read().devices).toHaveLength(0);
  });

  it("shows whole-device readings only for the current account and current address, preserving controls-only clients", async () => {
    const { db, assetId, deviceId, registryId } = prepare();
    const linked = unwrap(await linkHaDevice({ assetId, deviceId, role: "primary" }));
    const response = (account?: string) => controls(new Request("http://localhost/api/equipment/test/controls",
      { headers: account ? { "x-vh-equipment-readings": account } : {} }), { params: Promise.resolve({ assetId }) });
    async function readings() { return (await (await response(world.user.id)).json()).readings; }
    expect((await response("someone-else")).status).toBe(403);
    expect(await (await response()).json()).not.toHaveProperty("readings");
    expect(await readings()).toMatchObject([{ name: "Garage charge", state: "unknown", unit: "%" }]);
    writeTx(db, tx => {
      tx.insert(haEntity).values({ registryId: "private", entityId: "text.settings", deviceId,
        name: "Text settings", domain: "text", firstSeenMs: 1, lastSeenMs: 1 }).run();
      tx.update(haEntity).set({ entityId: "sensor.new_address" }).where(eq(haEntity.registryId, registryId)).run();
    });
    expect(await readings()).toMatchObject([{ address: "sensor.new_address", state: null }]);
    writeTx(db, tx => tx.update(haEntityState).set({ entityId: "sensor.new_address", state: "0" })
      .where(eq(haEntityState.registryId, registryId)).run());
    expect(await readings()).toMatchObject([{ address: "sensor.new_address", state: "0" }]);
    writeTx(db, tx => tx.update(assetHaLink).set({ linkState: "retired" }).where(eq(assetHaLink.id, linked.linkId)).run());
    expect(await readings()).toEqual([]);
  });

  it("preserves an existing primary, shows shared readings and respects a battery opt-out", async () => {
    const { input, db, read, assetId, registryId } = prepare();
    const other = seedAsset(world, { name: "Test meter" });
    unwrap(await linkHaEntity({ assetId: other, registryId, role: "primary" }));
    expect(expectRefusal(await connectEquipmentDevice(input))).toBe("ha_device_changed");
    unwrap(await linkHaEntity({ assetId, registryId: "light-control", role: "primary" }));
    const current = read().devices[0]!;
    expect(current).toMatchObject({ role: "status", otherEquipment: ["Test meter"] });
    expect(current.reasons).toContain("Already linked by a reading");
    const result = unwrap(await connectEquipmentDevice({ ...input, reviewKey: current.reviewKey, includeBattery: false }));
    expect(result.batteryLinked).toBe(false);
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.id, result.linkId)).get()?.role).toBe("status");
  });

  it.each(["removed", "ignored", "battery changed", "controls changed", "hardware changed", "retired"])("requires review after %s", async change => {
    const { input, db, deviceId, assetId, registryId } = prepare();
    writeTx(db, tx => {
      if (change === "retired") tx.update(asset).set({ status: "retired" }).where(eq(asset.id, assetId)).run();
      if (change === "removed") tx.update(haDevice).set({ removedAtMs: 3 }).where(eq(haDevice.deviceId, deviceId)).run();
      if (change === "ignored") tx.insert(haReview).values({ kind: "device", registryId: deviceId, ignored: true, updatedAtMs: 1, updatedBy: world.user.id }).run();
      if (change === "battery changed") tx.update(haEntity).set({ unitOfMeasurement: "V" }).where(eq(haEntity.registryId, registryId)).run();
      if (change === "controls changed") tx.update(haEntity).set({ disabledBy: "user" }).where(eq(haEntity.registryId, "light-control")).run();
      if (change === "hardware changed") tx.update(haDevice).set({ identifiersJson: "[]" }).where(eq(haDevice.deviceId, deviceId)).run();
    });
    expect(expectRefusal(await connectEquipmentDevice(input))).toBe("ha_device_changed");
    if (change === "retired") expect(expectRefusal(await linkHaEntity({ assetId, registryId, role: "status" }))).toBe("ha_target_inactive");
    expect(db.select().from(assetHaLink).all()).toHaveLength(0);
  });
});

describe("review power readings from notifications", () => {
  function meter(name: string) {
    const db = world.handle.db;
    const assetId = seedAsset(world, { name });
    const [deviceId, previousId, registryId, linkId, alertId] = [newId(), newId(), newId(), newId(), newId()] as const;
    const at = nowMs();
    const previous = `sensor.${name}_old`;
    const proposed = `sensor.${name}_power`;
    writeTx(db, tx => {
      tx.insert(haDevice).values({ deviceId, name: "Panel meter", firstSeenMs: at, lastSeenMs: at }).run();
      for (const [id, address] of [[previousId, previous], [registryId, proposed]] as const) {
        tx.insert(haEntity).values({ registryId: id, deviceId, entityId: address, domain: "sensor",
          name: "Current power", removedAtMs: id === previousId ? at : null, firstSeenMs: at, lastSeenMs: at }).run();
      }
      tx.insert(haEntityState).values({ registryId, entityId: proposed, state: "42",
        attributesJson: JSON.stringify({ device_class: "power", unit_of_measurement: "W" }),
        lastUpdatedMs: at, lastChangedMs: at, observedAtMs: at }).run();
      tx.insert(assetHaLink).values({ id: linkId, assetId, linkKind: "entity", haEntityRegistryId: previousId,
        role: "power", entityIdSnapshot: previous, notes: "Keep me", linkState: "missing", linkStateChangedAtMs: at,
        createdAtMs: at, updatedAtMs: at }).run();
      tx.insert(appAlert).values({ id: alertId, kind: "ha_link_missing", severity: "warning", entityTable: "asset_ha_link",
        entityId: linkId, title: name, firstSeenAtMs: at, lastSeenAtMs: at, dedupeKey: `ha_link_missing:${linkId}` }).run();
    });
    return { assetId, alertId, linkId, registryId, proposed, previous, deviceId, previousId };
  }

  it("binds a single suggested repair and its retry to the reviewed choice and account", async () => {
    const db = world.handle.db;
    const { assetId, linkId, registryId, proposed } = meter("panel");
    const source = missingRepairSource(db, assetId, linkId)!;
    const option = readRepairChoices(db, source).options[0]!;
    expect(option).toMatchObject({ suggested: true, id: registryId });
    const manual = readRepairChoices(db, source, { query: proposed }).options[0]!;
    expect(manual.suggested).toBeUndefined();
    expect(manual.reviewKey).not.toBe(option.reviewKey);
    const input = { assetId, linkId, registryId, reviewKey: option.reviewKey, suggested: option.suggested,
      expectedAccountId: world.user.id, idempotencyKey: newId() };
    expect(expectRefusal(await relinkHa({ ...input, suggested: undefined }))).toBe("ha_repair_changed");
    expect(expectRefusal(await relinkHa({ ...input, reviewKey: manual.reviewKey }))).toBe("ha_repair_changed");
    // A routine meter value change does not change the proposed identity.
    writeTx(db, tx => tx.update(haEntityState).set({ state: "63" }).where(eq(haEntityState.registryId, registryId)).run());
    for (let retry = 0; retry < 2; retry++) expect(unwrap(await relinkHa(input))).toEqual({ linkId });
    expect(expectRefusal(await relinkHa({ ...input, registryId: "another" }))).toBe("ha_repair_changed");
    expect(expectRefusal(await relinkHa({ ...input, expectedAccountId: "another" }))).toBe("ha_link_account_changed");
    expect(db.select().from(auditLog).where(eq(auditLog.action, "ha_link_repaired")).all()).toHaveLength(1);
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.id, linkId)).get())
      .toMatchObject({ linkState: "active", haEntityRegistryId: registryId, role: "power", notes: "Keep me" });
    mocks.userId.current = null;
    expect(expectRefusal(await relinkHa(input))).toBe("unauthorized");
  });

  it.each(["alternative", "competing link", "device owner", "sibling owner", "target rule", "open episode", "ignored"] as const)(
    "requires a new explicit choice after a change to the suggested repair (%s)", async change => {
      const db = world.handle.db;
      const { assetId, linkId, deviceId, registryId } = meter("panel");
      const source = missingRepairSource(db, assetId, linkId)!;
      const option = readRepairChoices(db, source).options[0]!;
      expect(option.suggested).toBe(true);
      const input = { assetId, linkId, registryId, reviewKey: option.reviewKey, suggested: option.suggested,
        expectedAccountId: world.user.id, idempotencyKey: newId() };
      const at = nowMs();
      const owner = seedAsset(world, { name: "Other panel" });
      writeTx(db, tx => {
        const peer = newId();
        if (change === "alternative" || change === "competing link" || change === "sibling owner") {
          tx.insert(haEntity).values({ registryId: peer, deviceId, entityId: "sensor.other_panel", domain: "sensor",
            deviceClass: change === "sibling owner" ? "voltage" : "power", unitOfMeasurement: change === "sibling owner" ? "V" : "W",
            removedAtMs: change === "competing link" ? at : null, firstSeenMs: at, lastSeenMs: at }).run();
        }
        if (change === "competing link") tx.insert(assetHaLink).values({ id: newId(), assetId, linkKind: "entity", role: "power",
          haEntityRegistryId: peer, linkState: "missing", createdAtMs: at, updatedAtMs: at }).run();
        if (change === "device owner" || change === "sibling owner") tx.insert(assetHaLink).values({
          id: newId(), assetId: owner, role: "status", createdAtMs: at, updatedAtMs: at,
          ...(change === "device owner" ? { linkKind: "device" as const, haDeviceId: deviceId }
            : { linkKind: "entity" as const, haEntityRegistryId: peer }),
        }).run();
        if (change === "target rule" || change === "open episode") {
          const ruleId = newId();
          tx.insert(conditionRule).values({ id: ruleId, kind: "low_battery", name: "Fixture", titleTemplate: "Check meter",
            createdAtMs: at, updatedAtMs: at,
            ...(change === "target rule" ? { scope: "entity" as const, haEntityRegistryId: registryId }
              : { scope: "all_batteries" as const, enabled: false }),
          }).run();
          if (change === "open episode") tx.insert(conditionEpisode).values({ id: newId(), ruleId, haEntityRegistryId: registryId,
            openedAtMs: at, openLocalDate: "2026-03-01", createdAtMs: at }).run();
        }
        if (change === "ignored") tx.insert(haReview).values({ kind: "entity", registryId, ignored: true, updatedAtMs: at, updatedBy: world.user.id }).run();
      });
      expect(expectRefusal(await relinkHa(input))).toBe("ha_repair_changed");
      const choices = readRepairChoices(db, source).options;
      expect(choices.some(row => row.suggested)).toBe(false);
      const current = choices.find(row => row.id === registryId)!;
      if (change === "device owner" || change === "sibling owner") expect(current.otherEquipment).toEqual(["Other panel"]);
      if (change === "alternative") {
        expect(choices).toHaveLength(2);
        unwrap(await relinkHa({ ...input, suggested: undefined, reviewKey: current.reviewKey }));
      }
    },
  );

  it("rejects live energy metadata that contradicts a cached power reading for manual and batch repair", async () => {
    const db = world.handle.db;
    const { assetId, linkId, registryId, alertId, proposed } = meter("panel");
    const alertIds = [alertId];
    writeTx(db, tx => tx.update(haEntity).set({ deviceClass: "power", unitOfMeasurement: "W" })
      .where(eq(haEntity.registryId, registryId)).run());
    const source = missingRepairSource(db, assetId, linkId)!;
    const manual = readRepairChoices(db, source, { query: proposed }).options[0]!;
    const { choices, expectedAccountId, requestId, reviewKey } = unwrap(await reviewPowerReadings({ alertIds }));
    expect(choices).toHaveLength(1);
    for (const metadata of [{ device_class: "energy" }, { unit_of_measurement: "kWh" }]) {
      writeTx(db, tx => tx.update(haEntityState).set({ attributesJson: JSON.stringify(metadata) })
        .where(eq(haEntityState.registryId, registryId)).run());
      expect(readRepairChoices(db, source).options).toHaveLength(0);
      expect(readRepairChoices(db, source, { query: proposed }).options).toHaveLength(0);
      expect(readRepairChoices(db, source, { selectedId: registryId }).options).toHaveLength(0);
      expect(expectRefusal(await relinkHa({ assetId, linkId, registryId, expectedAccountId, reviewKey: manual.reviewKey }))).toBe("ha_repair_changed");
      expect(expectRefusal(await reconnectPowerReadings({ alertIds, selected: alertIds, expectedAccountId, requestId, reviewKey }))).toBe("ha_repair_changed");
    }
    expect(db.select().from(assetHaLink).where(eq(assetHaLink.id, linkId)).get()?.linkState).toBe("missing");
  });

  it("uses only the chosen readings, resolves just their warnings and confirms a lost reply once", async () => {
    const db = world.handle.db;
    const one = meter("one"), two = meter("two"), three = meter("three");
    const alertIds = [one.alertId, two.alertId, three.alertId];
    const { choices, expectedAccountId, requestId, reviewKey } = unwrap(await reviewPowerReadings({ alertIds }));
    expect(choices).toHaveLength(3);
    expect(choices[0]).toMatchObject({ alertId: one.alertId, previous: one.previous, proposed: one.proposed,
      label: "Current power", context: "Panel meter · sensor · power · W", room: expect.any(String) });
    expect(JSON.stringify(choices)).not.toContain(one.registryId);
    const input = { expectedAccountId, requestId, reviewKey, alertIds, selected: [one.alertId, three.alertId] };
    expect(expectRefusal(await reconnectPowerReadings({ ...input, expectedAccountId: "different" }))).toBe("ha_link_account_changed");
    expect(expectRefusal(await reconnectPowerReadings({ ...input, selected: [one.alertId, one.alertId] }))).toBe("invalid_request");
    expect(expectRefusal(await reconnectPowerReadings({ ...input, selected: [one.alertId, "other"] }))).toBe("ha_repair_changed");
    const read = (id: string) => db.select().from(assetHaLink).where(eq(assetHaLink.id, id)).get();
    expect(read(one.linkId)?.linkState).toBe("missing");
    for (let retry = 0; retry < 2; retry++) expect(unwrap(await reconnectPowerReadings(input))).toEqual({ count: 2 });
    expect(expectRefusal(await reconnectPowerReadings({ ...input, selected: [two.alertId] }))).toBe("ha_repair_changed");
    for (const view of [one, three]) expect(read(view.linkId)).toMatchObject({ linkState: "active", role: "power",
      haEntityRegistryId: view.registryId, entityIdSnapshot: view.proposed, notes: "Keep me" });
    expect(read(two.linkId)?.linkState).toBe("missing");
    expect(db.select().from(auditLog).where(eq(auditLog.action, "ha_link_repaired")).all()).toHaveLength(2);
    expect(db.select().from(appAlert).all().filter(a => !a.resolvedAtMs).map(a => a.id)).toEqual([two.alertId]);
    mocks.userId.current = null;
    expect(expectRefusal(await reviewPowerReadings({ alertIds }))).toBe("unauthorized");
    expect(expectRefusal(await reconnectPowerReadings(input))).toBe("unauthorized");
  });

  it("rejects the whole review after a second alternative appears, with no partial repairs", async () => {
    const db = world.handle.db;
    const first = meter("one"), second = meter("two");
    const alertIds = [first.alertId, second.alertId];
    const { expectedAccountId, requestId, reviewKey } = unwrap(await reviewPowerReadings({ alertIds }));
    const at = nowMs();
    writeTx(db, tx => tx.insert(haEntity).values({ registryId: newId(), deviceId: second.deviceId, entityId: "sensor.third",
      domain: "sensor", deviceClass: "power", unitOfMeasurement: "W", firstSeenMs: at, lastSeenMs: at }).run());
    expect(expectRefusal(await reconnectPowerReadings({ alertIds, selected: alertIds, expectedAccountId, requestId, reviewKey }))).toBe("ha_repair_changed");
    expect(db.select().from(assetHaLink).all().every(link => link.linkState === "missing")).toBe(true);
    expect(unwrap(await reviewPowerReadings({ alertIds })).choices.map(row => row.alertId)).toEqual([first.alertId]);
  });

  it("leaves a reused address for full review even if the new owner is hidden or no longer a power sensor", async () => {
    const unit = meter("panel");
    const at = nowMs();
    writeTx(world.handle.db, tx => tx.insert(haEntity).values({
      registryId: newId(), entityId: unit.previous, domain: "sensor", deviceClass: "energy",
      unitOfMeasurement: "kWh", hiddenBy: "user", firstSeenMs: at, lastSeenMs: at,
    }).run());
    expect(unwrap(await reviewPowerReadings({ alertIds: [unit.alertId] })).choices).toHaveLength(0);
    const source = missingRepairSource(world.handle.db, unit.assetId, unit.linkId)!;
    const options = readRepairChoices(world.handle.db, source).options;
    expect(options).toHaveLength(1);
    expect(options[0]!.suggested).toBeUndefined();
  });

  it("leaves shared devices, dependencies, reused addresses and cumulative energy to individual review", async () => {
    const db = world.handle.db;
    const shared = meter("shared"), rule = meter("rule"), reused = meter("reused"), energy = meter("energy");
    const alertIds = [shared.alertId, rule.alertId, reused.alertId, energy.alertId];
    const { expectedAccountId, requestId, reviewKey } = unwrap(await reviewPowerReadings({ alertIds }));
    const at = nowMs();
    writeTx(db, tx => {
      tx.insert(assetHaLink).values({ id: newId(), assetId: energy.assetId, linkKind: "device", haDeviceId: shared.deviceId,
        role: "status", linkState: "active", createdAtMs: at, updatedAtMs: at }).run();
      tx.insert(conditionRule).values({ id: newId(), kind: "low_battery", name: "Rule", scope: "entity",
        haEntityRegistryId: rule.registryId, titleTemplate: "Check meter", createdAtMs: at, updatedAtMs: at }).run();
      tx.update(haEntity).set({ entityId: reused.previous, deviceClass: "power", unitOfMeasurement: "W" })
        .where(eq(haEntity.registryId, reused.registryId)).run();
      tx.update(haEntityState).set({ attributesJson: JSON.stringify({ device_class: "energy", unit_of_measurement: "kWh" }) })
        .where(eq(haEntityState.registryId, energy.registryId)).run();
    });
    expect(unwrap(await reviewPowerReadings({ alertIds })).choices).toHaveLength(0);
    expect(expectRefusal(await reconnectPowerReadings({ alertIds, selected: alertIds, expectedAccountId, requestId, reviewKey }))).toBe("ha_repair_changed");
  });
});

describe("sharing one saved supply with matching equipment", () => {
  function unit(name = "Air inlet", modelName = "F-201") {
    const id = seedAsset(world, { name });
    writeTx(world.handle.db, tx => tx.update(asset).set({ manufacturer: "Fixture", modelName }).where(eq(asset.id, id)).run());
    return id;
  }

  function lines(assetId: string) {
    return world.handle.db.select().from(assetConsumable).where(eq(assetConsumable.assetId, assetId)).all();
  }

  function request(sourceAssetId: string) {
    return { accountId: world.user.id, sourceAssetId, consumableId: lines(sourceAssetId)[0]!.id };
  }

  async function review(sourceAssetId: string) {
    const input = request(sourceAssetId);
    const result = unwrap(await readSupplyMatches(input));
    const targets = result.units.flatMap(row => row.reviewHash ? [{ assetId: row.assetId, reviewHash: row.reviewHash }] : []);
    return { ...input, requestId: newId(), targets };
  }

  it("adds only the reviewed amounts, preserving notes, revisions, other roles and inventory on retry", async () => {
    const db = world.handle.db;
    const source = unit("Original");
    const a = unit(), b = unit(), c = unit();
    const partId = seedPart(world, { trackingMode: "measured", unit: "l" });
    const targetLine = { partId, role: "fluid", qtyMilli: 125 };
    unwrap(await setConsumables({ assetId: source, consumables: [{ ...targetLine, notes: "Only for this installation" }] }));
    unwrap(await setConsumables({ assetId: a, consumables: [
      { partId: seedPart(world), role: "filter", qtyMilli: 1000, notes: "Keep on A" },
    ] }));
    const saved = lines(a)[0]!;
    const stamp = () => db.select().from(asset).where(eq(asset.id, a)).get()!.updatedAtMs;
    const before = stamp();
    const input = request(source);
    expect(supplyMatchCounts(db, source).get(input.consumableId)).toBe(3);
    const result = unwrap(await readSupplyMatches(input));
    expect(new Set(result.units.map(row => row.detail)).size).toBe(3);
    expect(JSON.stringify(result)).not.toContain("Only for this installation");
    const all = await review(source);
    const chosen = { ...all, targets: all.targets.filter(row => row.assetId !== c) };
    const later = unit();
    expect(unwrap(await saveSupplyMatches(chosen))).toEqual({ addedCount: 2, partId });
    const after = stamp();
    expect(after).toBeGreaterThan(before);
    expect(lines(a)).toHaveLength(2);
    expect(lines(a)).toContainEqual(saved);
    expect(lines(a)).toContainEqual(expect.objectContaining({ ...targetLine, notes: null }));
    expect(lines(b)).toMatchObject([{ ...targetLine, notes: null }]);
    expect(lines(c)).toEqual([]);
    expect(lines(later)).toEqual([]);
    expect(lines(source)[0]?.notes).toBe("Only for this installation");
    expect(supplyMatchCounts(db, source).get(input.consumableId)).toBe(2);
    expect(unwrap(await saveSupplyMatches(chosen))).toEqual({ addedCount: 2, partId });
    expect(stamp()).toBe(after);
    expect(expectRefusal(await saveSupplyMatches(all))).toBe("supply_matches_changed");
    unwrap(await setConsumables({ assetId: b, consumables: [] }));
    unwrap(await saveSupplyMatches(chosen));
    expect(lines(b)).toEqual([]);
    expect(db.select().from(auditLog).where(eq(auditLog.requestId, chosen.requestId)).all()).toHaveLength(2);
    expect(db.select().from(stockTransaction).all()).toEqual([]);
    expect(db.select().from(maintenanceOccurrence).all()).toEqual([]);
  });

  it("excludes incomplete, different or historical models and leaves conflicting lines untouched", async () => {
    const db = world.handle.db;
    const source = unit("Original");
    const same = unit("Identical", " f-201 ");
    const otherPart = unit(), otherRole = unit(), otherAmount = unit(), exact = unit();
    unit("Variant", "F-201+");
    unit("Unknown", "unknown");
    const virtual = unit(), software = unit(), inactive = unit(), retired = unit(), differentCode = unit();
    writeTx(db, tx => {
      tx.update(asset).set({ isVirtual: true }).where(eq(asset.id, virtual)).run();
      tx.update(asset).set({ category: "software" }).where(eq(asset.id, software)).run();
      tx.update(asset).set({ status: "planned" }).where(eq(asset.id, inactive)).run();
      tx.update(asset).set({ status: "removed", removedOn: "2026-09-01", replacedByAssetId: same })
        .where(eq(asset.id, retired)).run();
      tx.update(asset).set({ productCode: "Other-2" }).where(eq(asset.id, differentCode)).run();
    });
    const line = { partId: seedPart(world), role: "filter", qtyMilli: 2000 };
    for (const [assetId, item] of [
      [source, line], [exact, line], [otherAmount, { ...line, qtyMilli: 1000 }],
      [otherRole, { ...line, role: "seal" }], [otherPart, { ...line, partId: seedPart(world) }],
    ] as const) unwrap(await setConsumables({ assetId, consumables: [item] }));
    const { units } = unwrap(await readSupplyMatches(request(source)));
    expect(units).toHaveLength(5);
    expect(units.filter(row => row.reason !== null && row.reviewHash === null)).toHaveLength(4);
    const input = await review(source);
    expect(input.targets.map(row => row.assetId)).toEqual([same]);
    expect(expectRefusal(await saveSupplyMatches({ ...input, targets: [{ ...input.targets[0], assetId: exact }] })))
      .toBe("supply_matches_changed");
    unwrap(await saveSupplyMatches(input));
    expect(lines(otherAmount)[0]?.qtyMilli).toBe(1000);
  });

  it("rejects account switches and duplicate targets, and rechecks every target, source and item atomically", async () => {
    const db = world.handle.db;
    const source = unit(), a = unit(), b = unit();
    const line = { partId: seedPart(world), role: "filter", qtyMilli: 1000 };
    unwrap(await setConsumables({ assetId: source, consumables: [line] }));
    const first = await review(source);
    expect(expectRefusal(await readSupplyMatches({ ...request(source), accountId: newId() }))).toBe("account_changed");
    expect(expectRefusal(await saveSupplyMatches({ ...first, accountId: newId() }))).toBe("account_changed");
    expect(expectRefusal(await saveSupplyMatches({ ...first, targets: [...first.targets, first.targets[0]] })))
      .toBe("invalid_request");
    writeTx(db, tx => tx.update(asset).set({ name: "Changed after review" }).where(eq(asset.id, b)).run());
    expect(expectRefusal(await saveSupplyMatches(first))).toBe("supply_matches_changed");
    const second = await review(source);
    unwrap(await setConsumables({ assetId: source, consumables: [{ ...line, qtyMilli: 3000 }] }));
    expect(expectRefusal(await saveSupplyMatches(second))).toBe("supply_matches_changed");
    const third = await review(source);
    writeTx(db, tx => tx.update(part).set({ archivedAtMs: nowMs() }).where(eq(part.id, line.partId)).run());
    expect(expectRefusal(await saveSupplyMatches(third))).toBe("supply_matches_changed");
    expect(supplyMatchCounts(db, source).size).toBe(0);
    expect(lines(a)).toEqual([]);
    expect(lines(b)).toEqual([]);
  });

  it("blocks an open condition task, an existing battery, and a conflicting rule that appears after review", async () => {
    const db = world.handle.db;
    const source = unit(), a = unit(), b = unit(), c = unit(), configured = unit();
    const line = { partId: seedPart(world), role: "battery", qtyMilli: 2000 };
    const alternate = seedPart(world);
    unwrap(await setConsumables({ assetId: source, consumables: [line] }));
    unwrap(await setConsumables({ assetId: configured, consumables: [{ ...line, partId: alternate }] }));
    const initial = await review(source);
    const ruleId = newId(), at = nowMs();
    writeTx(db, tx => {
      tx.insert(conditionRule).values({
        id: ruleId, name: "Fixture rule", kind: "low_battery", scope: "asset", assetId: a,
        titleTemplate: "Replace battery", createdAtMs: at, updatedAtMs: at,
      }).run();
      tx.insert(maintenanceOccurrence).values({
        id: newId(), source: "condition", conditionRuleId: ruleId, assetId: a, title: "Battery task", status: "pending",
        dueDate: "2026-09-03", originalDueDate: "2026-09-03", assignmentMode: "shared", createdAtMs: at, updatedAtMs: at,
      }).run();
      tx.insert(conditionRule).values({
        id: newId(), name: "Different default", kind: "low_battery", scope: "asset", assetId: b,
        defaultPartId: alternate, titleTemplate: "Replace battery", createdAtMs: at, updatedAtMs: at,
      }).run();
    });
    expect(expectRefusal(await saveSupplyMatches(initial))).toBe("supply_matches_changed");
    const next = await review(source);
    expect(next.targets.map(row => row.assetId)).toEqual([c]);
    expect(lines(a)).toEqual([]);
    expect(lines(b)).toEqual([]);
    expect(lines(c)).toEqual([]);
    expect(lines(configured)[0]?.partId).toBe(alternate);
    unwrap(await saveSupplyMatches(next));
    expect(lines(c)).toMatchObject([line]);
    expect(db.select().from(stockTransaction).all()).toEqual([]);
    unwrap(await setConsumables({ assetId: source, consumables: [line, { ...line, partId: alternate }] }));
    expect(supplyMatchCounts(db, source).size).toBe(0);
  });

  it("checks a global rule’s default and published materials and excludes unsafe battery configurations", async () => {
    const db = world.handle.db;
    const source = unit(), target = unit();
    const partId = seedPart(world);
    const line = { partId, role: "battery", qtyMilli: 1000 };
    for (const unsafe of [seedPart(world, { trackingMode: "measured" }), seedPart(world, { isKit: true })]) {
      unwrap(await setConsumables({ assetId: source, consumables: [{ ...line, partId: unsafe }] }));
      expect(supplyMatchCounts(db, source).size).toBe(0);
    }
    unwrap(await setConsumables({ assetId: source, consumables: [line] }));
    const ruleId = newId(), procedureId = newId(), versionId = newId();
    const otherPartId = seedPart(world);
    const stamp = { createdAtMs: nowMs(), updatedAtMs: nowMs() };
    writeTx(db, tx => {
      tx.insert(conditionRule).values({
        id: ruleId, name: "All sensors", kind: "low_battery", scope: "all_batteries", defaultPartId: otherPartId,
        titleTemplate: "Replace battery", ...stamp,
      }).run();
    });
    expect((await review(source)).targets).toEqual([]);
    writeTx(db, tx => tx.update(conditionRule).set({ defaultPartId: partId }).where(eq(conditionRule.id, ruleId)).run());
    const matches = await review(source);
    expect(matches.targets.map(row => row.assetId)).toEqual([target]);
    writeTx(db, tx => {
      tx.insert(procedure).values({ id: procedureId, title: "Test", slug: "battery-setup", ...stamp }).run();
      tx.insert(procedureVersion).values({
        id: versionId, procedureId, version: 1, status: "published", publishedAtMs: nowMs(), ...stamp,
      }).run();
      tx.update(procedure).set({ currentVersionId: versionId }).where(eq(procedure.id, procedureId)).run();
      tx.insert(procedureMaterial).values({ id: newId(), versionId, partId: otherPartId, qtyMilli: 2000 }).run();
      tx.update(conditionRule).set({ procedureId }).where(eq(conditionRule.id, ruleId)).run();
    });
    expect(expectRefusal(await saveSupplyMatches(matches))).toBe("supply_matches_changed");
    expect(lines(target)).toEqual([]);
  });

  it("matches an HA model code exactly and respects entity defaults reached through device links", async () => {
    const db = world.handle.db;
    const sensor = () => {
      const fixture = seedHaDevice();
      const id = seedAsset(world);
      const at = nowMs();
      writeTx(db, tx => {
        tx.insert(assetHaLink).values({
          id: newId(), assetId: id, linkKind: "device", haDeviceId: fixture.deviceId, linkState: "active",
          role: "primary", createdAtMs: at, updatedAtMs: at,
        }).run();
      });
      return { id, ...fixture };
    };
    const source = sensor(), a = sensor(), b = sensor();
    const line = { partId: seedPart(world), role: "battery", qtyMilli: 1000 };
    unwrap(await setConsumables({ assetId: source.id, consumables: [line] }));
    const initial = await review(source.id);
    expect(initial.targets).toHaveLength(2);
    const alternate = seedPart(world);
    const at = nowMs();
    writeTx(db, tx => {
      tx.update(haDevice).set({ modelCode: "B-2" }).where(eq(haDevice.deviceId, b.deviceId)).run();
      tx.insert(conditionRule).values({
        id: newId(), kind: "low_battery", name: "Entity default", scope: "entity", defaultPartId: alternate,
        haEntityRegistryId: a.registryId, titleTemplate: "Check battery", createdAtMs: at, updatedAtMs: at,
      }).run();
    });
    expect(expectRefusal(await saveSupplyMatches(initial))).toBe("supply_matches_changed");
    expect(unwrap(await readSupplyMatches(request(source.id))).units).toMatchObject([{ assetId: a.id, reviewHash: null }]);
    expect(lines(a.id)).toEqual([]);
    expect(lines(b.id)).toEqual([]);
  });
});
