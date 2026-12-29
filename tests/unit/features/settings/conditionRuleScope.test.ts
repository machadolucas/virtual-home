/**
 * A condition rule's target columns follow its scope.
 *
 * Two things this pins:
 *  - an **entity-scoped rule can actually be created**. The scope select has always offered "One
 *    specific entity", but the dialog rendered a picker for `asset` only, so `haEntityRegistryId`
 *    stayed null and the action's refine rejected with `invalid_request` on a path nothing on
 *    screen pointed at;
 *  - **the unused target is cleared**, not carried. The write had `scope === "asset" ? assetId :
 *    assetId` — both branches identical — so a rule narrowed from one appliance to "every battery"
 *    kept the appliance in `asset_id` and read as scoped to something it no longer watched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const mocks = vi.hoisted(() => ({ userId: { current: null as string | null } }));

vi.mock("server-only", () => ({}));

vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
  revalidateTag: () => undefined,
}));

vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const;
  }
  const requireSession = async () => {
    if (mocks.userId.current === null) throw new UnauthorizedError();
    return { user: { id: mocks.userId.current }, session: { id: "test-session" } };
  };
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  assetConsumable, assetHaLink, conditionEpisode, conditionRule, haDevice, haEntity, haEntityState, householdSetting,
  maintenanceOccurrence, procedure, procedureMaterial, procedureVersion,
} from "@/db/schema";
import { resolveRule } from "@/domain/condition";
import { deleteConditionRule, setConditionRuleEnabled, upsertConditionRule } from "@/server/actions/ha/rules";
import { listConditionRules } from "@/server/queries/ha/mappings";
import { expectRefusal, makeWorld, seedAsset, seedPart, teardown, unwrap, type World } from "../inventory/actionSetup";

const T0 = 1_760_000_000_000;
const REGISTRY_ID = "reg_hrv_supply_temp";

let world: World;

beforeEach(() => {
  world = makeWorld();
  mocks.userId.current = world.user.id;
  writeTx(world.handle.db, (tx) => {
    tx.insert(haEntity)
      .values({
        registryId: REGISTRY_ID,
        entityId: "sensor.hrv_supply_temperature",
        domain: "sensor",
        firstSeenMs: T0,
        lastSeenMs: T0,
      })
      .run();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  mocks.userId.current = null;
  teardown(world);
});

function baseInput(overrides: Record<string, unknown>) {
  return {
    ruleId: null,
    name: "Supply air too cold",
    kind: "threshold_below" as const,
    scope: "entity" as const,
    priority: "normal" as const,
    titleTemplate: "Check the HRU: {{asset}}",
    enabled: true,
    ...overrides,
  };
}

function ruleRow(id: string) {
  return world.handle.db.select().from(conditionRule).where(eq(conditionRule.id, id)).get();
}

describe("battery reminder editor", () => {
  const global = { kind: "low_battery", scope: "all_batteries", name: "Battery", titleTemplate: "Replace battery" };

  it("checks the account for all writes and validates review timestamps", async () => {
    const wrong = { expectedAccountId: "other-member" };
    expect(expectRefusal(await upsertConditionRule({ ...global, ...wrong }))).toBe("ha_link_account_changed");
    const { ruleId } = unwrap(await upsertConditionRule(global));
    const review = { ruleId, ...wrong };
    expect(expectRefusal(await upsertConditionRule({ ...global, ...review }))).toBe("ha_link_account_changed");
    expect(expectRefusal(await setConditionRuleEnabled({ ...review, enabled: false }))).toBe("ha_link_account_changed");
    expect(expectRefusal(await deleteConditionRule(review))).toBe("ha_link_account_changed");
    for (const expectedUpdatedAtMs of [-1, 0.1]) {
      expect(expectRefusal(await deleteConditionRule({ ruleId, expectedUpdatedAtMs }))).toBe("invalid_request");
    }
    expect(ruleRow(ruleId)?.enabled).toBe(true);
  });

  it("rejects stale edits, switches and deletions even when two writes occur in the same millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(T0);
    const { ruleId } = unwrap(await upsertConditionRule(global));
    const current = () => ({
      ruleId, expectedAccountId: world.user.id, expectedUpdatedAtMs: listConditionRules(world.handle.db)[0]!.updatedAtMs,
    });
    const old = current();
    unwrap(await upsertConditionRule({ ...global, ...old, name: "Updated" }));
    expect(current().expectedUpdatedAtMs).toBe(T0 + 1);
    expect(expectRefusal(await upsertConditionRule({ ...global, ...old }))).toBe("rule_changed");
    expect(expectRefusal(await setConditionRuleEnabled({ ...old, enabled: false }))).toBe("rule_changed");
    expect(expectRefusal(await deleteConditionRule(old))).toBe("rule_changed");
    expect(ruleRow(ruleId)).toMatchObject({ name: "Updated", enabled: true });
    unwrap(await setConditionRuleEnabled({ ...current(), enabled: false }));
    const latest = current();
    expect(latest.expectedUpdatedAtMs).toBe(T0 + 2);
    unwrap(await deleteConditionRule(latest));
    expect(expectRefusal(await upsertConditionRule({ ...global, ...latest }))).toBe("rule_changed");
  });

  it("checks the combined household and rule thresholds on each save and activation", async () => {
    const defaults = (batteryClearPct: number) => writeTx(world.handle.db, tx => {
      tx.update(householdSetting).set({ batteryThresholdPct: 20, batteryClearPct }).run();
    });
    defaults(40);
    expect(expectRefusal(await upsertConditionRule({ ...global, thresholdPct: 40 }))).toBe("rule_thresholds_invalid");
    expect(expectRefusal(await upsertConditionRule({ ...global, clearThresholdPct: 19 }))).toBe("rule_thresholds_invalid");
    const { ruleId } = unwrap(await upsertConditionRule({ ...global, thresholdPct: 35, enabled: false }));
    defaults(30);
    expect(expectRefusal(await setConditionRuleEnabled({ ruleId, enabled: true }))).toBe("rule_thresholds_invalid");
    expect(ruleRow(ruleId)).toMatchObject({ enabled: false, thresholdPct: 35, clearThresholdPct: null });
  });

  it("validates a new battery target against the registry, preserves old targets and allows disabled drafts", async () => {
    const { db } = world.handle;
    const target = { ...global, scope: "entity", haEntityRegistryId: REGISTRY_ID };
    expect(expectRefusal(await upsertConditionRule(target))).toBe("rule_battery_unavailable");
    const { ruleId } = unwrap(await upsertConditionRule({ ...target, enabled: false }));
    const enable = () => setConditionRuleEnabled({ ruleId, enabled: true });
    expect(expectRefusal(await enable())).toBe("rule_battery_unavailable");
    writeTx(db, tx => {
      tx.insert(haDevice).values({ deviceId: "meter", firstSeenMs: T0, lastSeenMs: T0 }).run();
      tx.update(haEntity).set({ deviceId: "meter", entityId: "sensor.meter_battery", deviceClass: "battery" })
        .where(eq(haEntity.registryId, REGISTRY_ID)).run();
      tx.update(haDevice).set({ canonicalBatteryEntityId: REGISTRY_ID }).where(eq(haDevice.deviceId, "meter")).run();
      tx.insert(haEntityState).values({ registryId: REGISTRY_ID, entityId: "sensor.meter_battery", state: "unavailable",
        lastUpdatedMs: T0, lastChangedMs: T0, observedAtMs: T0 }).run();
    });
    unwrap(await enable());
    expect(expectRefusal(await upsertConditionRule(target))).toBe("rule_already_enabled");
    writeTx(db, tx => tx.update(haEntity).set({ removedAtMs: T0 }).where(eq(haEntity.registryId, REGISTRY_ID)).run());
    unwrap(await upsertConditionRule({ ...target, ruleId, name: "Remember the old battery" }));
    expect(ruleRow(ruleId)?.haEntityRegistryId).toBe(REGISTRY_ID);
    unwrap(await setConditionRuleEnabled({ ruleId, enabled: false }));
    expect(expectRefusal(await enable())).toBe("rule_battery_unavailable");
  });

  it("keeps global and equipment exceptions independent and blocks duplicate active targets", async () => {
    unwrap(await upsertConditionRule(global));
    expect(expectRefusal(await upsertConditionRule(global))).toBe("rule_already_enabled");
    const unit = { ...global, scope: "asset", assetId: seedAsset(world) };
    const { ruleId } = unwrap(await upsertConditionRule(unit));
    const draft = unwrap(await upsertConditionRule({ ...unit, enabled: false }));
    const other = unwrap(await upsertConditionRule({ ...unit, assetId: seedAsset(world) }));
    expect(expectRefusal(await upsertConditionRule({ ...unit, ruleId: other.ruleId }))).toBe("rule_already_enabled");
    expect(expectRefusal(await setConditionRuleEnabled({ ...draft, enabled: true }))).toBe("rule_already_enabled");
    unwrap(await setConditionRuleEnabled({ ruleId, enabled: false }));
    unwrap(await setConditionRuleEnabled({ ...draft, enabled: true }));
    expect(ruleRow(draft.ruleId)?.enabled).toBe(true);
  });
});

describe("battery reminders with open work", () => {
  const global = { kind: "low_battery", scope: "all_batteries", name: "Battery", titleTemplate: "Replace cell" };
  const reading = { ...global, scope: "entity", haEntityRegistryId: REGISTRY_ID };
  const audit = { createdAtMs: T0, updatedAtMs: T0 };

  function monitor() {
    const assetId = seedAsset(world);
    writeTx(world.handle.db, tx => {
      tx.insert(haDevice).values({ deviceId: "probe", firstSeenMs: T0, lastSeenMs: T0 }).run();
      tx.update(haEntity).set({ deviceId: "probe", deviceClass: "battery", entityId: "sensor.probe_battery" })
        .where(eq(haEntity.registryId, REGISTRY_ID)).run();
      tx.update(haDevice).set({ canonicalBatteryEntityId: REGISTRY_ID }).where(eq(haDevice.deviceId, "probe")).run();
      tx.insert(assetHaLink).values({
        id: newId(), assetId, linkKind: "device", role: "primary", haDeviceId: "probe", linkState: "renamed", ...audit,
      }).run();
    });
    return { ...global, scope: "asset", assetId };
  }

  function episode(ruleId: string, assetId: string) {
    writeTx(world.handle.db, tx => tx.insert(conditionEpisode).values({
      id: newId(), ruleId, assetId, haEntityRegistryId: REGISTRY_ID,
      openedAtMs: T0, openLocalDate: "2026-09-10", createdAtMs: T0,
    }).run());
  }

  function openTask(conditionRuleId: string, assetId: string, procedureVersionId?: string) {
    const id = newId();
    writeTx(world.handle.db, tx => tx.insert(maintenanceOccurrence).values({
      id, source: "condition", conditionRuleId, assetId, procedureVersionId, title: "Replace battery",
      dueDate: "2026-09-10", originalDueDate: "2026-09-10", status: "due", assignmentMode: "shared", ...audit,
    }).run());
    return id;
  }

  it("requires turning off an open watch before changing its kind or target but allows renaming it", async () => {
    const unit = monitor();
    const { ruleId } = unwrap(await upsertConditionRule(reading));
    episode(ruleId, unit.assetId);
    unwrap(await upsertConditionRule({ ...reading, ruleId, name: "Probe reminder" }));
    expect(expectRefusal(await upsertConditionRule({ ...reading, kind: "threshold_below", ruleId }))).toBe("rule_open_episode");
    expect(expectRefusal(await upsertConditionRule({ ...unit, ruleId, enabled: false }))).toBe("rule_open_episode");
    expect(world.handle.db.select().from(conditionEpisode).get()?.closedAtMs).toBeNull();
    unwrap(await setConditionRuleEnabled({ ruleId, enabled: false }));
    expect(world.handle.db.select().from(conditionEpisode).get()?.closeReason).toBe("rule_disabled");
    unwrap(await upsertConditionRule({ ...unit, ruleId }));
    expect(ruleRow(ruleId)?.assetId).toBe(unit.assetId);
  });

  it("blocks only exceptions that would take over an open alert, including on activation", async () => {
    const unit = monitor();
    const { ruleId } = unwrap(await upsertConditionRule(global));
    episode(ruleId, unit.assetId);
    expect(expectRefusal(await upsertConditionRule(unit))).toBe("rule_open_override");
    const draft = unwrap(await upsertConditionRule({ ...reading, enabled: false }));
    expect(expectRefusal(await setConditionRuleEnabled({ ...draft, enabled: true }))).toBe("rule_open_override");
    expect(ruleRow(draft.ruleId)?.enabled).toBe(false);
    // A direct reading link now supersedes the whole-device link.
    const direct = seedAsset(world);
    writeTx(world.handle.db, tx => tx.insert(assetHaLink).values({
      id: newId(), assetId: direct, linkKind: "entity", role: "battery_level", haEntityRegistryId: REGISTRY_ID, ...audit,
    }).run());
    unwrap(await upsertConditionRule(unit));
    expect(resolveRule(world.handle.db, REGISTRY_ID)?.rule.id).toBe(ruleId);
    expect(expectRefusal(await upsertConditionRule({ ...unit, assetId: direct }))).toBe("rule_open_override");
  });

  it("leaves an existing reading exception in control when adding a broader rule", async () => {
    const unit = monitor();
    const { ruleId } = unwrap(await upsertConditionRule(reading));
    episode(ruleId, unit.assetId);
    unwrap(await upsertConditionRule(global));
    unwrap(await upsertConditionRule(unit));
    expect(resolveRule(world.handle.db, REGISTRY_ID)?.rule.id).toBe(ruleId);
  });

  it("checks the winning rule’s open task on the exact unit, including after the alert clears", async () => {
    const unit = monitor();
    const { ruleId } = unwrap(await upsertConditionRule(unit));
    const id = openTask(ruleId, unit.assetId);
    expect(expectRefusal(await upsertConditionRule(reading))).toBe("rule_open_override");
    writeTx(world.handle.db, tx => tx.update(maintenanceOccurrence).set({ status: "skipped", closedAtMs: T0 })
      .where(eq(maintenanceOccurrence.id, id)).run());
    openTask(ruleId, seedAsset(world));
    unwrap(await upsertConditionRule(reading));
  });

  it("protects the actual fallback on open tasks even with a disabled rule and permits unrelated changes", async () => {
    const assetId = seedAsset(world);
    const original = seedPart(world);
    const other = seedPart(world);
    const { ruleId } = unwrap(await upsertConditionRule({ ...global, defaultPartId: original }));
    openTask(ruleId, assetId);
    unwrap(await setConditionRuleEnabled({ ruleId, enabled: false }));
    const draft = { ...global, ruleId, enabled: false };
    for (const defaultPartId of [other, null]) {
      expect(expectRefusal(await upsertConditionRule({ ...draft, defaultPartId }))).toBe("rule_open_supply");
    }
    unwrap(await upsertConditionRule({ ...draft, name: "New name", defaultPartId: original }));
    expect(ruleRow(ruleId)?.defaultPartId).toBe(original);
    writeTx(world.handle.db, tx => tx.insert(assetConsumable).values({
      id: newId(), assetId, partId: original, role: "battery", qtyMilli: 2000,
    }).run());
    unwrap(await upsertConditionRule({ ...draft, defaultPartId: other }));
  });

  it("blocks a newly required supply unless the task has its own instructions with materials", async () => {
    const { ruleId } = unwrap(await upsertConditionRule(global));
    const id = openTask(ruleId, seedAsset(world));
    const draft = { ...global, ruleId, defaultPartId: seedPart(world) };
    expect(expectRefusal(await upsertConditionRule(draft))).toBe("rule_open_supply");
    const partId = seedPart(world);
    const procedureId = newId();
    const versionId = newId();
    writeTx(world.handle.db, tx => {
      tx.insert(procedure).values({ id: procedureId, title: "Service", slug: "service", ...audit }).run();
      tx.insert(procedureVersion).values({ id: versionId, procedureId, version: 1, status: "published", ...audit }).run();
      tx.insert(procedureMaterial).values({ id: newId(), versionId, partId, qtyMilli: 1000, isRequired: false }).run();
      tx.update(maintenanceOccurrence).set({ procedureVersionId: versionId }).where(eq(maintenanceOccurrence.id, id)).run();
    });
    unwrap(await upsertConditionRule(draft));
    expect(ruleRow(ruleId)?.defaultPartId).toBe(draft.defaultPartId);
  });
});

describe("upsertConditionRule scope targets", () => {
  it("creates an entity-scoped rule when the entity is supplied", async () => {
    const result = await upsertConditionRule(
      baseInput({ haEntityRegistryId: REGISTRY_ID }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = ruleRow(result.data.ruleId);
    expect(row?.scope).toBe("entity");
    expect(row?.haEntityRegistryId).toBe(REGISTRY_ID);
  });

  it("refuses an entity-scoped rule with no entity, naming the field", async () => {
    const result = await upsertConditionRule(baseInput({ haEntityRegistryId: null }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("invalid_request");
    // The dialog reads this path to highlight the picker; without a picker there was nothing to
    // highlight, which is what made the whole scope unreachable.
    const details = result.details as { fieldErrors?: Record<string, string[]> };
    expect(Object.keys(details.fieldErrors ?? {})).toContain("haEntityRegistryId");
  });

  it("clears the entity when the rule is widened to every battery", async () => {
    const created = await upsertConditionRule(baseInput({ haEntityRegistryId: REGISTRY_ID }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const widened = await upsertConditionRule(
      baseInput({
        ruleId: created.data.ruleId,
        kind: "low_battery",
        scope: "all_batteries",
        // The form still posts what it last held; the server is what must not keep it.
        haEntityRegistryId: REGISTRY_ID,
      }),
    );
    expect(widened.ok).toBe(true);

    const row = ruleRow(created.data.ruleId);
    expect(row?.scope).toBe("all_batteries");
    expect(row?.haEntityRegistryId).toBeNull();
  });

  it("clears the equipment when the rule is narrowed to one entity", async () => {
    const assetId = seedAsset(world, { name: "Heat recovery unit" });

    const created = await upsertConditionRule(
      baseInput({ kind: "low_battery", scope: "asset", assetId }),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(ruleRow(created.data.ruleId)?.assetId).toBe(assetId);

    const narrowed = await upsertConditionRule(
      baseInput({
        ruleId: created.data.ruleId,
        scope: "entity",
        assetId,
        haEntityRegistryId: REGISTRY_ID,
      }),
    );
    expect(narrowed.ok).toBe(true);

    const row = ruleRow(created.data.ruleId);
    expect(row?.assetId).toBeNull();
    expect(row?.haEntityRegistryId).toBe(REGISTRY_ID);
  });
});
