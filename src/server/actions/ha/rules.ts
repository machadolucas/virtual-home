"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import {
  assetHaLink, conditionEpisode, conditionRule, haDevice, haEntity, maintenanceOccurrence as task,
  OCCURRENCE_OPEN_STATUSES,
} from "@/db/schema";
import { assetsForEntity } from "@/domain/assets";
import { resolveRule } from "@/domain/condition";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { expectedMaterialsForTasks, writeAudit } from "@/domain/inventory";
import { action, freshAction } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { readHouseholdRow, userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import {
  deleteConditionRuleInput,
  setConditionRuleEnabledInput,
  upsertConditionRuleInput,
} from "./schemas";

type Rule = typeof conditionRule.$inferSelect;
type Review = { ruleId?: string | null; expectedAccountId?: string; expectedUpdatedAtMs?: number };

function reviewedRule(tx: Db, accountId: string, input: Review & { ruleId: string }): Rule;
function reviewedRule(tx: Db, accountId: string, input: Review): Rule | null;
function reviewedRule(tx: Db, accountId: string, input: Review): Rule | null {
  if (input.expectedAccountId !== undefined && input.expectedAccountId !== accountId) {
    throw new HttpError(403, "ha_link_account_changed");
  }
  const row = input.ruleId ? tx.select().from(conditionRule).where(eq(conditionRule.id, input.ruleId)).get() : null;
  if (input.expectedUpdatedAtMs !== undefined && input.expectedUpdatedAtMs !== row?.updatedAtMs) {
    throw new ConflictError("rule_changed");
  }
  if (!row && input.ruleId) throw new NotFoundError("condition_rule", input.ruleId);
  return row ?? null;
}

type Watch = Pick<Rule, "kind" | "scope" | "assetId" | "haEntityRegistryId">;

function sameWatch(before: Rule, next: Watch) {
  return before.kind === next.kind && before.scope === next.scope
    && (next.scope !== "entity" || before.haEntityRegistryId === next.haEntityRegistryId)
    && (next.scope !== "asset" || before.assetId === next.assetId);
}

function protectOpenWork(tx: Db, before: Rule, next: Watch & Pick<Rule, "defaultPartId">) {
  // Recovery looks up an episode by the currently effective rule and reading.
  if (before.enabled && !sameWatch(before, next) && tx.select({ id: conditionEpisode.id }).from(conditionEpisode)
    .where(and(eq(conditionEpisode.ruleId, before.id), isNull(conditionEpisode.closedAtMs))).get()) {
    throw new ConflictError("rule_open_episode");
  }
  if (before.defaultPartId === next.defaultPartId) return;
  // Disabling a rule leaves its tasks open. Resolve their materials without the
  // fallback so adding, replacing and removing it all follow the same test.
  const tasks = tx.select({
    id: task.id, source: task.source, assetId: task.assetId, planId: task.planId,
    procedureVersionId: task.procedureVersionId,
  }).from(task).where(and(eq(task.conditionRuleId, before.id), inArray(task.status, OCCURRENCE_OPEN_STATUSES))).all();
  for (let i = 0; i < tasks.length; i += 500) {
    const batch = tasks.slice(i, i + 500).map(row => ({ ...row, conditionRuleId: null }));
    const lines = expectedMaterialsForTasks(tx, batch);
    if (batch.some(row => !lines.get(row.id)?.length)) throw new ConflictError("rule_open_supply");
  }
}

/** An exception can displace an existing reminder without editing that reminder's row. */
function protectEffectiveRule(tx: Db, before: Rule | null, next: Watch) {
  if (next.scope === "all_batteries") return;
  const readings = tx.selectDistinct({ registryId: haEntity.registryId, deviceId: haDevice.deviceId })
    .from(haDevice).innerJoin(haEntity, eq(haEntity.registryId, haDevice.canonicalBatteryEntityId))
    .leftJoin(assetHaLink, and(inArray(assetHaLink.linkState, ["active", "renamed"]), or(
      eq(assetHaLink.haEntityRegistryId, haEntity.registryId),
      and(isNull(assetHaLink.haEntityRegistryId), eq(assetHaLink.haDeviceId, haDevice.deviceId)),
    )))
    .where(and(isNull(haEntity.removedAtMs), isNull(haDevice.removedAtMs),
      next.scope === "entity" ? eq(haEntity.registryId, next.haEntityRegistryId!) : eq(assetHaLink.assetId, next.assetId!),
    )).all();

  for (const { registryId, deviceId } of readings) {
    // The engine prefers direct links over device links, then the first
    // matching equipment rule. A lower-priority edit leaves the winner alone.
    const owners = assetsForEntity(tx, registryId, deviceId);
    if (next.scope === "asset" && !owners.includes(next.assetId!)) continue;
    const current = resolveRule(tx, registryId);
    if (!current || current.rule.id === before?.id || current.matchedBy === "entity") continue;
    if (next.scope === "asset" && current.matchedBy === "asset"
      && owners.indexOf(current.rule.assetId!) < owners.indexOf(next.assetId!)) continue;
    const unit = next.scope === "asset" ? next.assetId : owners[0];
    const episode = tx.select({ id: conditionEpisode.id }).from(conditionEpisode).where(and(
      eq(conditionEpisode.ruleId, current.rule.id), eq(conditionEpisode.haEntityRegistryId, registryId),
      isNull(conditionEpisode.closedAtMs),
    )).get();
    const work = unit && tx.select({ id: task.id }).from(task).where(and(
      eq(task.conditionRuleId, current.rule.id), eq(task.assetId, unit), inArray(task.status, OCCURRENCE_OPEN_STATUSES),
    )).get();
    if (episode || work) throw new ConflictError("rule_open_override");
  }
}

function validateBatteryRule(tx: Db, before: Rule | null, next: Watch & Pick<Rule,
  "thresholdPct" | "clearThresholdPct" | "enabled"
>) {
  if (next.kind !== "low_battery") return;
  const household = readHouseholdRow(tx);
  const low = next.thresholdPct ?? household.batteryThresholdPct;
  const clear = next.clearThresholdPct ?? household.batteryClearPct;
  if (clear <= low) throw new ValidationError("rule_thresholds_invalid", "Choose a clear level above the low level.");

  // Keep old targets editable. Check the registry and precedence only when adding a new watch.
  if (!next.enabled || (before?.enabled && sameWatch(before, next))) return;

  if (next.scope === "entity") {
    const battery = tx.select({ id: haEntity.registryId }).from(haEntity)
      .innerJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
      .where(and(
        eq(haEntity.registryId, next.haEntityRegistryId!),
        eq(haEntity.registryId, haDevice.canonicalBatteryEntityId),
        isNull(haEntity.removedAtMs), isNull(haDevice.removedAtMs),
        isNull(haEntity.disabledBy), isNull(haEntity.hiddenBy), isNull(haDevice.disabledBy),
      )).get();
    if (!battery) throw new ConflictError("rule_battery_unavailable");
  }

  // resolveRule picks only the oldest enabled rule for a given scope and target.
  const duplicate = tx.select({ id: conditionRule.id }).from(conditionRule).where(and(
    eq(conditionRule.enabled, true), eq(conditionRule.kind, next.kind), eq(conditionRule.scope, next.scope),
    before ? ne(conditionRule.id, before.id) : undefined,
    next.scope === "asset" ? eq(conditionRule.assetId, next.assetId!) : undefined,
    next.scope === "entity" ? eq(conditionRule.haEntityRegistryId, next.haEntityRegistryId!) : undefined,
  )).get();
  if (duplicate) throw new ConflictError("rule_already_enabled");
  protectEffectiveRule(tx, before, next);
}

/**
 * Condition rules — the things that turn Home Assistant readings into maintenance work.
 *
 * Two properties the form has to preserve, both from §6.3:
 *  - **Hysteresis is not optional.** A rule with no clear level and no sustain would open a task
 *    the first time a battery dips to 14 % and close it the next reading. The schema allows nulls
 *    (they fall back to `household_setting`), and the UI says so rather than pretending the fields
 *    are blank because nothing applies.
 *  - **A rule never fabricates history.** Disabling one closes its open episodes with
 *    `rule_disabled`; the *occurrence* it opened stays open, because a task nobody did is still a
 *    task (§6.5).
 */

export const upsertConditionRule = action(upsertConditionRuleInput, async (input, session) => {
  const { db } = getDb();
  const ruleId = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const before = reviewedRule(tx, session.user.id, input);
      const ctx = userContext(session, tx);
      const at = before ? Math.max(nowMs(), before.updatedAtMs + 1) : nowMs();
      const values = {
        kind: input.kind,
        name: input.name,
        scope: input.scope,
        // Both target columns are cleared unless the scope actually uses them. Otherwise a rule
        // edited from "one piece of equipment" down to "every battery" keeps the old `asset_id`,
        // and the row reads as scoped to something it no longer watches.
        assetId: input.scope === "asset" ? (input.assetId ?? null) : null,
        haEntityRegistryId: input.scope === "entity" ? (input.haEntityRegistryId ?? null) : null,
        thresholdPct: input.thresholdPct ?? null,
        clearThresholdPct: input.clearThresholdPct ?? null,
        sustainMinutes: input.sustainMinutes ?? null,
        clearSustainMinutes: input.clearSustainMinutes ?? null,
        defaultPartId: input.defaultPartId ?? null,
        priority: input.priority,
        // Shared, always: this household has no notion of "your rule".
        assignmentMode: "shared" as const,
        assigneeUserId: null,
        titleTemplate: input.titleTemplate,
        enabled: input.enabled,
        updatedAtMs: at,
        updatedBy: ctx.actorUserId,
      };

      if (before) protectOpenWork(tx, before, values);
      validateBatteryRule(tx, before, values);
      const id = before?.id ?? newId();
      if (!before) {
        tx.insert(conditionRule)
          .values({ id, ...values, createdAtMs: at, createdBy: ctx.actorUserId })
          .run();
      } else {
        tx.update(conditionRule).set(values).where(eq(conditionRule.id, id)).run();
        if (before.enabled && !input.enabled) closeOpenEpisodes(tx, ctx, id, at);
      }

      writeAudit(tx, ctx, {
        entityTable: "condition_rule",
        entityId: id,
        action: before ? "updated" : "created",
        summary: `${input.kind} rule “${input.name}” (${input.scope})`,
      });
      return id;
    }),
  );
  revalidatePath("/settings/home-assistant");
  revalidatePath("/equipment");
  return { ruleId };
});

export const setConditionRuleEnabled = action(
  setConditionRuleEnabledInput,
  async (input, session) => {
    const { db } = getDb();
    mapDomainErrors(() =>
      writeTx(db, (tx) => {
        const before = reviewedRule(tx, session.user.id, input);
        const ctx = userContext(session, tx);
        const at = Math.max(nowMs(), before.updatedAtMs + 1);
        if (input.enabled) validateBatteryRule(tx, before, { ...before, enabled: true });
        tx.update(conditionRule)
          .set({ enabled: input.enabled, updatedAtMs: at, updatedBy: ctx.actorUserId })
          .where(eq(conditionRule.id, input.ruleId))
          .run();
        if (before.enabled && !input.enabled) closeOpenEpisodes(tx, ctx, input.ruleId, at);
        writeAudit(tx, ctx, {
          entityTable: "condition_rule",
          entityId: input.ruleId,
          action: "updated",
          summary: `rule “${before.name}” ${input.enabled ? "enabled" : "disabled"}`,
          changes: { enabled: [before.enabled, input.enabled] },
        });
      }),
    );
    revalidatePath("/settings/home-assistant");
    return { ok: true as const };
  },
);

export const deleteConditionRule = freshAction(deleteConditionRuleInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const before = reviewedRule(tx, session.user.id, input);
      const ctx = userContext(session, tx);
      // `maintenance_occurrence.condition_rule_id` is ON DELETE RESTRICT, so a rule that has ever
      // produced a task cannot be deleted. Disabling it is the honest alternative: the tasks it
      // produced were real.
      const at = Math.max(nowMs(), before.updatedAtMs + 1);
      closeOpenEpisodes(tx, ctx, input.ruleId, at);
      try {
        tx.delete(conditionRule).where(eq(conditionRule.id, input.ruleId)).run();
      } catch {
        throw new ValidationError(
          "rule_has_history",
          "this rule has already produced tasks, so it cannot be deleted — disable it instead",
          { ruleId: input.ruleId },
        );
      }
      writeAudit(tx, ctx, {
        entityTable: "condition_rule",
        entityId: input.ruleId,
        action: "deleted",
        summary: `rule “${before.name}” deleted`,
      });
    }),
  );
  revalidatePath("/settings/home-assistant");
  return { ok: true as const };
});

/**
 * Close this rule's open episodes with `rule_disabled`.
 *
 * The occurrences those episodes opened are left alone on purpose (§6.5): switching a rule off
 * stops watching, it does not assert that anybody replaced a battery.
 */
function closeOpenEpisodes(
  tx: Parameters<Parameters<typeof writeTx>[1]>[0],
  ctx: ReturnType<typeof userContext>,
  ruleId: string,
  atMs: number,
): void {
  const open = tx
    .select()
    .from(conditionEpisode)
    .where(eq(conditionEpisode.ruleId, ruleId))
    .all()
    .filter((row) => row.closedAtMs === null);
  for (const episode of open) {
    tx.update(conditionEpisode)
      .set({ closedAtMs: atMs, closeReason: "rule_disabled" })
      .where(eq(conditionEpisode.id, episode.id))
      .run();
    writeAudit(tx, ctx, {
      entityTable: "condition_episode",
      entityId: episode.id,
      action: "closed",
      summary: "episode closed because its rule was switched off; any task it opened stays open",
    });
  }
}
