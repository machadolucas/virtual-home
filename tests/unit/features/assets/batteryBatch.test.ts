import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  asset, assetHaLink, auditLog, conditionEpisode, conditionRule, haDevice, haEntity,
  haEntityState, haReview, householdSetting, idempotencyKey, maintenanceOccurrence,
} from "@/db/schema";
import { resolveRule } from "@/domain/condition";
import { runHousekeeping } from "@/worker/jobs/housekeeping";
import { readBatteryBatch, saveBatteryBatch } from "@/server/actions/ha/batteryBatch";
import type { BatteryBatchReview } from "@/server/queries/assets/batteryBatch";
import { expectRefusal, makeWorld, seedAsset, teardown, unwrap, type World } from "../inventory/actionSetup";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  const requireSession = async () => {
    if (!auth.userId) throw new UnauthorizedError();
    return { user: { id: auth.userId } };
  };
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

const stamp = { createdAtMs: 1, updatedAtMs: 1 };
const seen = { firstSeenMs: 1, lastSeenMs: 1 };
let world: World;
beforeEach(() => {
  world = makeWorld();
  auth.userId = world.user.id;
  writeTx(world.handle.db, tx => tx.update(householdSetting).set({
    batteryThresholdPct: 16, batteryClearPct: 38, batterySustainMinutes: 45, batteryClearSustainMinutes: 80,
  }).run());
});
afterEach(() => teardown(world));

function source(key: string) {
  const assetId = seedAsset(world, { name: "Sensor " + key });
  const registryId = "cell-" + key;
  const deviceId = "device-" + key;
  const entityId = "sensor.cell_" + key;
  writeTx(world.handle.db, tx => {
    tx.insert(haDevice).values({ deviceId, ...seen }).run();
    tx.insert(haEntity).values({ registryId, deviceId, entityId, domain: "sensor", ...seen }).run();
    tx.update(haDevice).set({ canonicalBatteryEntityId: registryId }).where(eq(haDevice.deviceId, deviceId)).run();
    tx.insert(assetHaLink).values({
      id: newId(), assetId, haEntityRegistryId: registryId, role: "battery_level", linkKind: "entity", ...stamp,
    }).run();
  });
  return { assetId, registryId, deviceId, entityId };
}

function review(rows: { assetId: string }[]) {
  return readBatteryBatch({ expectedAccountId: world.user.id, assetIds: rows.map(row => row.assetId) });
}

function submission(review: BatteryBatchReview) {
  return {
    expectedAccountId: world.user.id, requestId: "batch-review",
    targets: review.eligible.map(({ assetId, registryId, reviewHash }) => ({ assetId, registryId, reviewHash })),
  };
}

it("reviews and rechecks many units with bounded reads, then saves only the checked rules", async () => {
  const { db, sqlite } = world.handle;
  const rows = Array.from({ length: 48 }, (_, index) => source(String(index)));
  const first = rows[0]!;
  const other = seedAsset(world);
  writeTx(db, tx => {
    // A direct link outranks another unit's whole-device connection.
    tx.insert(assetHaLink).values({
      id: newId(), assetId: other, haDeviceId: first.deviceId, role: "primary", linkKind: "device", ...stamp,
    }).run();
    tx.update(assetHaLink).set({ linkState: "renamed" }).where(eq(assetHaLink.assetId, first.assetId)).run();
    tx.insert(haEntityState).values({
      registryId: first.registryId, entityId: first.entityId, state: "unavailable",
      lastUpdatedMs: 1, lastChangedMs: 1, observedAtMs: 1,
    }).run();
  });
  const prepare = vi.spyOn(sqlite, "prepare");
  const reads = () => prepare.mock.calls.filter(([statement]) => /^select/i.test(statement)).length;
  try {
    const preview = unwrap(await review(rows));
    expect(preview).toMatchObject({ low: 16, clear: 38, sustain: 45, recovery: 80, skipped: [] });
    expect(preview.eligible).toHaveLength(48);
    expect(preview.eligible[0]).toMatchObject({ ...first, assetName: "Sensor 0" });
    expect(reads()).toBeLessThanOrEqual(7);
    writeTx(db, tx => tx.update(haEntityState).set({ state: "3" }).run());
    const input = submission(preview);
    input.targets.pop();
    prepare.mockClear();
    expect(unwrap(await saveBatteryBatch(input))).toEqual({ addedCount: 47 });
    expect(reads()).toBeLessThanOrEqual(9);
  } finally {
    prepare.mockRestore();
  }
  expect(resolveRule(db, rows.at(-1)!.registryId)).toBeNull();
  expect(resolveRule(db, first.registryId)).toMatchObject({
    matchedBy: "entity",
    rule: {
      name: "Low battery · Sensor 0", enabled: true, assetId: null, assignmentMode: "shared", priority: "normal",
      thresholdPct: null, clearThresholdPct: null, sustainMinutes: null, clearSustainMinutes: null,
    },
    thresholds: { lowPct: 16, clearPct: 38, sustainLowMinutes: 45, sustainClearMinutes: 80 },
  });
  expect(db.select().from(auditLog).where(eq(auditLog.requestId, "batch-review")).all()).toHaveLength(47);
  expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
  expect(db.select().from(conditionEpisode).all()).toHaveLength(0);
});

it("explains unsupported equipment, inactive sources, shared owners, hidden readings and protected rules", async () => {
  const { db } = world.handle;
  const planned = seedAsset(world, { status: "planned" });
  const software = seedAsset(world, { category: "software" });
  const virtual = source("virtual"), missing = source("missing"), other = source("other"), old = source("old");
  const shared = source("shared"), hidden = source("hidden"), enabled = source("enabled"), paused = source("paused");
  writeTx(db, tx => {
    tx.update(asset).set({ isVirtual: true }).where(eq(asset.id, virtual.assetId)).run();
    tx.update(assetHaLink).set({ linkState: "missing" }).where(eq(assetHaLink.assetId, missing.assetId)).run();
    tx.update(assetHaLink).set({ role: "status" }).where(eq(assetHaLink.assetId, other.assetId)).run();
    tx.update(haDevice).set({ canonicalBatteryEntityId: null }).where(eq(haDevice.deviceId, old.deviceId)).run();
    tx.insert(assetHaLink).values({
      id: newId(), assetId: other.assetId, haEntityRegistryId: shared.registryId, role: "status", linkKind: "entity", ...stamp,
    }).run();
    tx.insert(haReview).values({
      kind: "device", registryId: hidden.deviceId, ignored: true, updatedAtMs: 1, updatedBy: world.user.id,
    }).run();
    tx.insert(conditionRule).values([
      { id: newId(), name: "Already on", kind: "low_battery", scope: "asset", assetId: enabled.assetId, titleTemplate: "Cell", ...stamp },
      { id: newId(), name: "Paused", kind: "low_battery", scope: "entity", haEntityRegistryId: paused.registryId,
        enabled: false, titleTemplate: "Cell", ...stamp },
    ]).run();
  });
  const preview = unwrap(await review([
    { assetId: planned }, { assetId: software }, virtual, missing, other, old, shared, hidden, enabled, paused,
  ]));
  expect(preview.eligible).toEqual([]);
  expect(preview.skipped.map(row => row.reason)).toEqual([
    "equipment", "equipment", "equipment", "reading", "reading", "reading", "shared", "hidden", "enabled", "paused",
  ]);
});

it("protects alerts after ownership changes and unfinished work after recovery", async () => {
  const { db } = world.handle;
  const open = source("open"), recovered = source("recovered"), busy = source("busy");
  const previous = seedAsset(world);
  const ruleId = newId();
  const episode = newId();
  writeTx(db, tx => {
    tx.insert(conditionRule).values({
      id: ruleId, name: "Past watch", kind: "low_battery", scope: "all_batteries", enabled: false, titleTemplate: "Cell", ...stamp,
    }).run();
    const base = { ruleId, assetId: previous, openedAtMs: 1, openLocalDate: "2026-03-10", createdAtMs: 1 };
    tx.insert(conditionEpisode).values([
      { ...base, id: newId(), haEntityRegistryId: open.registryId },
      { ...base, id: episode, haEntityRegistryId: recovered.registryId, closedAtMs: 5, closeReason: "manual" },
    ]).run();
    const task = { source: "condition", conditionRuleId: ruleId, assignmentMode: "shared", title: "Check battery",
      dueDate: "2026-03-10", originalDueDate: "2026-03-10", ...stamp } as const;
    tx.insert(maintenanceOccurrence).values([
      { ...task, id: newId(), status: "pending", assetId: previous, conditionEpisodeId: episode },
      { ...task, id: newId(), status: "due", assetId: busy.assetId },
    ]).run();
  });
  const preview = unwrap(await review([open, recovered, busy]));
  expect(preview.skipped.map(row => row.reason)).toEqual(["open_work", "open_work", "open_work"]);
});

it.each(["name", "identity", "link", "hidden", "defaults", "global", "paused"] as const)(
  "rejects the entire save when one reviewed target changes (%s)", async change => {
    const { db } = world.handle;
    const first = source("first"), last = source("last");
    const input = submission(unwrap(await review([first, last])));
    writeTx(db, tx => {
      if (change === "name") tx.update(asset).set({ name: "Renamed" }).where(eq(asset.id, last.assetId)).run();
      if (change === "identity") tx.update(haEntity).set({ uniqueId: "other" }).where(eq(haEntity.registryId, last.registryId)).run();
      if (change === "link") tx.update(assetHaLink).set({ linkState: "retired" }).where(eq(assetHaLink.assetId, last.assetId)).run();
      if (change === "hidden") tx.update(haEntity).set({ hiddenBy: "user" }).where(eq(haEntity.registryId, last.registryId)).run();
      if (change === "defaults") tx.update(householdSetting).set({ batterySustainMinutes: 55 }).run();
      if (change === "global" || change === "paused") tx.insert(conditionRule).values({
        id: newId(), name: "Existing", kind: "low_battery", titleTemplate: "Check", ...stamp,
        scope: change === "global" ? "all_batteries" : "entity", enabled: change === "global",
        haEntityRegistryId: change === "global" ? null : last.registryId,
      }).run();
    });
    expect(expectRefusal(await saveBatteryBatch(input))).toBe("reminder_changed");
    expect(db.select().from(conditionRule).where(eq(conditionRule.haEntityRegistryId, first.registryId)).all()).toEqual([]);
    expect(db.select().from(auditLog).all()).toEqual([]);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
  },
);

it("confirms a day-old batch without restoring a removed reminder", async () => {
  const { db } = world.handle;
  const row = source("sensor");
  const input = submission(unwrap(await review([row])));
  const receipt = unwrap(await saveBatteryBatch(input));
  const saved = db.select().from(idempotencyKey).get()!;
  writeTx(db, tx => tx.delete(conditionRule).where(eq(conditionRule.haEntityRegistryId, row.registryId)).run());
  runHousekeeping({ handle: world.handle, checkpoint: false, clock: { now: () => saved.createdAtMs + 25 * 3_600_000 } });
  expect(unwrap(await saveBatteryBatch(input))).toEqual(receipt);
  expect(db.select().from(conditionRule).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toHaveLength(1);
  const fresh = submission(unwrap(await review([row])));
  expect(unwrap(await saveBatteryBatch({ ...fresh, requestId: "new-review" }))).toEqual(receipt);
  expect(db.select().from(conditionRule).all()).toHaveLength(1);
});

it("binds the receipt to account and exact payload without undoing later pauses", async () => {
  const { db } = world.handle;
  const rows = [source("first"), source("last")];
  const input = submission(unwrap(await review(rows)));
  const receipt = unwrap(await saveBatteryBatch(input));
  writeTx(db, tx => tx.update(conditionRule).set({ enabled: false }).run());
  expect(unwrap(await saveBatteryBatch(input))).toEqual(receipt);
  expect(expectRefusal(await saveBatteryBatch({ ...input, targets: input.targets.slice(0, 1) }))).toBe("reminder_changed");
  expect(expectRefusal(await saveBatteryBatch({ ...input, requestId: "next-save" }))).toBe("reminder_changed");
  auth.userId = "different-user";
  expect(expectRefusal(await review(rows))).toBe("ha_link_account_changed");
  expect(expectRefusal(await saveBatteryBatch(input))).toBe("ha_link_account_changed");
  auth.userId = "";
  expect(expectRefusal(await review(rows))).toBe("unauthorized");
  expect(expectRefusal(await saveBatteryBatch(input))).toBe("unauthorized");
  expect(db.select().from(conditionRule).all().map(row => row.enabled)).toEqual([false, false]);
  expect(db.select().from(auditLog).all()).toHaveLength(2);
});

it("rejects oversized or repeated reviews, empty submissions and duplicate identities", async () => {
  const row = source("first");
  const input = submission(unwrap(await review([row])));
  const item = input.targets[0]!;
  expect(expectRefusal(await review([row, row]))).toBe("invalid_request");
  expect(expectRefusal(await review(Array.from({ length: 201 }, () => ({ assetId: newId() }))))).toBe("invalid_request");
  for (const targets of [[], [item, item], [item, { ...item, assetId: newId() }], [item, { ...item, registryId: "another" }]]) {
    expect(expectRefusal(await saveBatteryBatch({ ...input, targets }))).toBe("invalid_request");
  }
  expect(expectRefusal(await saveBatteryBatch({ ...input, targets: [{ ...item, registryId: "another" }] }))).toBe("reminder_changed");
  expect(world.handle.db.select().from(conditionRule).all()).toEqual([]);
});
