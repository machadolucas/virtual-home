import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  asset, assetHaLink, auditLog, completion, conditionEpisode, conditionRule, haDevice, haEntity,
  haEntityState, householdSetting, maintenanceOccurrence, stockTransaction,
} from "@/db/schema";
import { resolveRule } from "@/domain/condition";
import { startEquipmentReminder } from "@/server/actions/ha/equipmentReminder";
import { expectRefusal, makeWorld, seedAsset, teardown, unwrap, type World } from "../inventory/actionSetup";

const mocks = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  const requireSession = async () => {
    if (!mocks.userId) throw new UnauthorizedError();
    return { user: { id: mocks.userId }, session: { id: "test-session" } };
  };
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

const at = 1_760_000_000_000;
const seen = { firstSeenMs: at, lastSeenMs: at };
const stamp = { createdAtMs: at, updatedAtMs: at };
const assetName = "Window sensor";
const deviceId = "fixture-contact";
const registryId = "fixture-cell";
const entityId = "sensor.contact_battery";
let world: World;
let assetId: string;

beforeEach(() => {
  world = makeWorld();
  mocks.userId = world.user.id;
  assetId = seedAsset(world, { name: assetName });
  writeTx(world.handle.db, tx => {
    tx.update(householdSetting).set({
      batteryThresholdPct: 14, batteryClearPct: 35, batterySustainMinutes: 45, batteryClearSustainMinutes: 90,
    }).run();
    tx.insert(haDevice).values({ deviceId, ...seen }).run();
    tx.insert(haEntity).values({ registryId, deviceId, entityId, domain: "sensor", deviceClass: "battery", ...seen }).run();
    tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).run();
    tx.insert(assetHaLink).values({
      id: newId(), assetId, haDeviceId: deviceId, linkKind: "device", role: "primary", ...stamp,
    }).run();
  });
});

afterEach(() => {
  mocks.userId = null;
  teardown(world);
});

function review() {
  return { expectedAccountId: world.user.id, assetId, assetName, deviceId, registryId,
    low: 14, clear: 35, sustain: 45, recovery: 90 };
}

function existingRule(scope: "all_batteries" | "asset" | "entity", enabled: boolean, owner = assetId) {
  const id = newId();
  writeTx(world.handle.db, tx => tx.insert(conditionRule).values({
    id, kind: "low_battery", name: "Existing rule", scope, enabled, titleTemplate: "Replace cell",
    assetId: scope === "asset" ? owner : null, haEntityRegistryId: scope === "entity" ? registryId : null, ...stamp,
  }).run());
  return id;
}

it("watches the reviewed reading across an address rename and uses current household defaults without recording work", async () => {
  const { db } = world.handle;
  const input = review();
  writeTx(db, tx => {
    tx.update(haEntity).set({ entityId: "sensor.window_battery" }).run();
    tx.update(assetHaLink).set({ linkState: "renamed" }).run();
    tx.insert(haEntityState).values({
      registryId, entityId: "sensor.window_battery", state: "2", lastChangedMs: at, lastUpdatedMs: at, observedAtMs: at,
    }).run();
  });
  const { ruleId } = unwrap(await startEquipmentReminder(input));
  expect(resolveRule(db, registryId)).toMatchObject({
    matchedBy: "entity",
    rule: {
      id: ruleId, scope: "entity", assetId: null, haEntityRegistryId: registryId, enabled: true,
      titleTemplate: "Replace battery: {{asset}}", assignmentMode: "shared", priority: "normal",
      thresholdPct: null, clearThresholdPct: null, sustainMinutes: null, clearSustainMinutes: null,
    },
    thresholds: { lowPct: 14, clearPct: 35, sustainLowMinutes: 45, sustainClearMinutes: 90 },
  });
  expect(expectRefusal(await startEquipmentReminder(input))).toBe("reminder_changed");
  expect(db.select().from(conditionRule).all()).toHaveLength(1);
  expect(db.select().from(auditLog).where(eq(auditLog.entityTable, "condition_rule")).all())
    .toMatchObject([{ entityId: ruleId, action: "created", actorUserId: world.user.id }]);
  writeTx(db, tx => tx.update(householdSetting).set({ batteryThresholdPct: 18 }).run());
  expect(resolveRule(db, registryId)?.thresholds.lowPct).toBe(18);
  expect(db.select().from(assetHaLink).all()).toHaveLength(1);
  expect(db.select().from(conditionEpisode).all()).toHaveLength(0);
  expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
  expect(db.select().from(completion).all()).toHaveLength(0);
  expect(db.select().from(stockTransaction).all()).toHaveLength(0);
});

it("requires the original account and a complete review", async () => {
  const input = review();
  expect(expectRefusal(await startEquipmentReminder({ ...input, enabled: false }))).toBe("invalid_request");
  mocks.userId = "another-account";
  expect(expectRefusal(await startEquipmentReminder(input))).toBe("ha_link_account_changed");
  mocks.userId = null;
  expect(expectRefusal(await startEquipmentReminder(input))).toBe("unauthorized");
  expect(world.handle.db.select().from(conditionRule).all()).toHaveLength(0);
});

it.each([
  { batteryThresholdPct: 15 }, { batteryClearPct: 36 },
  { batterySustainMinutes: 46 }, { batteryClearSustainMinutes: 91 },
])("rejects a household change after review: %o", async change => {
  const input = review();
  writeTx(world.handle.db, tx => tx.update(householdSetting).set(change).run());
  expect(expectRefusal(await startEquipmentReminder(input))).toBe("reminder_changed");
  expect(world.handle.db.select().from(conditionRule).all()).toHaveLength(0);
});

it.each(["equipment", "retired", "device", "reading", "hidden", "override", "shared"] as const)(
  "rechecks the equipment and reading under the write lock (%s)", async change => {
    const { db } = world.handle;
    const input = review();
    const other = seedAsset(world);
    writeTx(db, tx => {
      if (change === "equipment") tx.update(asset).set({ name: "Different sensor" }).where(eq(asset.id, assetId)).run();
      if (change === "retired") tx.update(asset).set({ status: "retired", removedOn: "2026-09-10" }).where(eq(asset.id, assetId)).run();
      if (change === "hidden") tx.update(haEntity).set({ hiddenBy: "user" }).run();
      if (change === "device") {
        // Retain the same registry identity and owner, but move the reading to different hardware.
        tx.insert(haDevice).values({ deviceId: "new-device", ...seen }).run();
        tx.update(haEntity).set({ deviceId: "new-device" }).run();
        tx.update(haDevice).set({ canonicalBatteryEntityId: null }).where(eq(haDevice.deviceId, deviceId)).run();
        tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, "new-device")).run();
        tx.update(assetHaLink).set({ haDeviceId: "new-device" }).run();
      }
      if (change === "reading") {
        tx.insert(haEntity).values({ registryId: "other", deviceId, domain: "sensor", entityId: "sensor.other", ...seen }).run();
        tx.update(haDevice).set({ canonicalBatteryEntityId: "other" }).run();
      }
      if (change === "shared") tx.insert(assetHaLink).values({
        id: newId(), assetId: other, linkKind: "device", haDeviceId: deviceId, role: "status", ...stamp,
      }).run();
      if (change === "override") tx.insert(assetHaLink).values({
        id: newId(), assetId: other, linkKind: "entity", haEntityRegistryId: registryId, role: "status", ...stamp,
      }).run();
    });
    expect(expectRefusal(await startEquipmentReminder(input))).toBe("reminder_changed");
    expect(db.select().from(conditionRule).all()).toHaveLength(0);
  },
);

it.each([
  { scope: "all_batteries", enabled: true },
  { scope: "entity", enabled: true }, { scope: "entity", enabled: false },
  { scope: "asset", enabled: true }, { scope: "asset", enabled: false },
] as const)("leaves existing $scope rules alone (enabled $enabled)", async ({ scope, enabled }) => {
  const input = review();
  const id = existingRule(scope, enabled);
  expect(expectRefusal(await startEquipmentReminder(input))).toBe("reminder_changed");
  expect(world.handle.db.select().from(conditionRule).all()).toMatchObject([{ id, enabled }]);
});

it("blocks an open alert on this reading even when the previous equipment owned it", async () => {
  const { db } = world.handle;
  const previous = seedAsset(world);
  const ruleId = existingRule("asset", true, previous);
  writeTx(db, tx => tx.insert(conditionEpisode).values({
    id: newId(), ruleId, assetId: previous, haEntityRegistryId: registryId,
    openedAtMs: at, openLocalDate: "2026-09-10", createdAtMs: at,
  }).run());
  expect(expectRefusal(await startEquipmentReminder(review()))).toBe("reminder_open_work");
  expect(db.select().from(conditionEpisode).get()?.closedAtMs).toBeNull();
  expect(db.select().from(conditionRule).all()).toHaveLength(1);
});

it("protects the equipment's open alert after its original reading is replaced", async () => {
  const { db } = world.handle;
  const old = "old-cell";
  writeTx(db, tx => {
    tx.insert(haEntity).values({ registryId: old, entityId: "sensor.old", domain: "sensor", removedAtMs: at, ...seen }).run();
    const ruleId = newId();
    tx.insert(conditionRule).values({
      id: ruleId, name: "Old reading", kind: "low_battery", scope: "entity", enabled: true,
      haEntityRegistryId: old, titleTemplate: "Replace cell", ...stamp,
    }).run();
    tx.insert(conditionEpisode).values({
      id: newId(), ruleId, assetId, haEntityRegistryId: old, openedAtMs: at, openLocalDate: "2026-09-10", createdAtMs: at,
    }).run();
  });
  expect(expectRefusal(await startEquipmentReminder(review()))).toBe("reminder_open_work");
  writeTx(db, tx => tx.update(conditionEpisode).set({ closedAtMs: at + 1, closeReason: "manual" }).run());
  unwrap(await startEquipmentReminder(review()));
  expect(db.select().from(conditionEpisode).all()).toMatchObject([{ haEntityRegistryId: old, closeReason: "manual" }]);
});

it.each(["pending", "due"] as const)("protects %s work even after the whole-house rule is disabled", async status => {
  const { db } = world.handle;
  const conditionRuleId = existingRule("all_batteries", false);
  const id = newId();
  writeTx(db, tx => tx.insert(maintenanceOccurrence).values({
    id, source: "condition", conditionRuleId, assetId, title: "Replace battery",
    dueDate: "2026-09-10", originalDueDate: "2026-09-10", status, assignmentMode: "shared", ...stamp,
  }).run());
  expect(expectRefusal(await startEquipmentReminder(review()))).toBe("reminder_open_work");
  expect(db.select().from(maintenanceOccurrence).get()).toMatchObject({ id, status });
  writeTx(db, tx => tx.update(maintenanceOccurrence).set({ status: "skipped", closedAtMs: at }).run());
  unwrap(await startEquipmentReminder(review()));
  expect(db.select().from(conditionRule).all()).toHaveLength(2);
});
