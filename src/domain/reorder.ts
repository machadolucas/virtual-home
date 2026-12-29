/**
 * Reorder suggestions: "you have one filter left and two changes are due before Christmas".
 *
 * Design: `docs/design-notes/domain-scheduling-inventory.md` §1.8 (thresholds and lead times) and
 * §1.5 (`asset_consumable` feeding upcoming demand).
 *
 * Read-only and pure: it takes a `tx` and a `today`, never the wall clock, so a test can ask what
 * the household will need in 90 days from any date.
 *
 * Scope note — demand comes from the occurrences that **exist**: every open occurrence whose
 * `due_date` falls inside the horizon, with its expected materials resolved exactly as the
 * completion form would resolve them. It deliberately does not project a plan's *next* cycle: that
 * would mean re-running `computeNextDue` speculatively, and a suggestion built on a guessed date is
 * worse than one built on a real task. Since a plan has at most one open occurrence at a time
 * (`ux_occ_open_per_plan`), the open occurrence *is* the plan's projection.
 */
import { and, asc, inArray, lte, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  maintenanceOccurrence,
  part,
  stockTransaction,
  shoppingRequest,
  type PartUnit,
} from "@/db/schema";
import { ValidationError } from "@/domain/errors";
import { addDaysLocal, isValidLocalDate, type LocalDate } from "@/domain/time";
import { expectedMaterialsForTasks } from "@/domain/inventory";

export interface DemandSource {
  /** `'plan'` for scheduled work, `'condition'` for a battery task, `'manual'` for ad-hoc. */
  kind: "plan" | "condition" | "manual";
  occurrenceId: string;
  title: string;
  dueDate: LocalDate;
  qtyMilli: number;
  isRequired: boolean;
}

export interface ReorderSuggestion {
  partId: string;
  partName: string;
  unit: PartUnit;
  isKit: boolean;
  onHandMilli: number;
  /** Required quantities only. Optional lines remain visible in demandSources. */
  expectedDemandMilli: number;
  /** Shelf stock plus recorded movements due within the horizon, less expected demand. */
  projectedBalanceMilli: number;
  reorderThresholdMilli: number | null;
  reorderTargetMilli: number | null;
  leadTimeDays: number | null;
  suggest: boolean;
  /** How much to buy to get back to the target (0 when nothing is suggested). */
  suggestedOrderMilli: number;
  /** A one-time quantity to buy, independent of the recurring stock policy. */
  request: { remainingMilli: number; version: string } | null;
  /** Human sentence for the UI, e.g. "1 kit left, 2 tasks in 90 days need 2 kits". */
  reason: string;
  demandSources: DemandSource[];
}

export interface ReorderOptions {
  /** How far ahead to look. Defaults to `household_setting.reorder_horizon_days` at the caller. */
  horizonDays: number;
  /** LocalDate the horizon starts from. */
  today: LocalDate;
}

/** `2000` → `"2 pcs"`; a kit counts in kits, which is what the user sees on the shelf. */
function quantityLabel(qtyMilli: number, unit: PartUnit, isKit: boolean): string {
  const amount = qtyMilli / 1000;
  const singular = Math.abs(amount) === 1;
  if (isKit) return `${amount} ${singular ? "kit" : "kits"}`;
  return `${amount} ${unit === "pcs" && singular ? "pc" : unit}`;
}

/**
 * One suggestion per stocked, unarchived part, ordered by name. Every part is listed — `suggest`
 * says whether to act — so the inventory page can show the whole shelf with the urgent rows marked.
 */
export function reorderSuggestions(tx: Db, options: ReorderOptions): ReorderSuggestion[] {
  const { horizonDays, today } = options;
  if (!Number.isInteger(horizonDays) || horizonDays < 1) {
    throw new ValidationError("horizon_invalid", "horizonDays must be a positive whole number", {
      horizonDays,
    });
  }
  if (!isValidLocalDate(today)) {
    throw new ValidationError("today_invalid", "today must be a YYYY-MM-DD local date", { today });
  }
  const horizonEnd = addDaysLocal(today, horizonDays);

  // Every open task that lands inside the horizon (overdue ones included — their due date is in
  // the past, which is still ≤ the horizon end).
  const occurrences = tx
    .select({
      id: maintenanceOccurrence.id,
      source: maintenanceOccurrence.source,
      title: maintenanceOccurrence.title,
      dueDate: maintenanceOccurrence.dueDate,
      planId: maintenanceOccurrence.planId,
      procedureVersionId: maintenanceOccurrence.procedureVersionId,
      assetId: maintenanceOccurrence.assetId,
      conditionRuleId: maintenanceOccurrence.conditionRuleId,
    })
    .from(maintenanceOccurrence)
    .where(
      and(
        inArray(maintenanceOccurrence.status, ["pending", "due"]),
        lte(maintenanceOccurrence.dueDate, horizonEnd),
      ),
    )
    .orderBy(asc(maintenanceOccurrence.dueDate), asc(maintenanceOccurrence.id))
    .all();

  const demand = new Map<string, DemandSource[]>();
  // Bound SQL parameters even for a long horizon with many overdue tasks.
  const batchSize = 500;
  for (let start = 0; start < occurrences.length; start += batchSize) {
    const batch = occurrences.slice(start, start + batchSize);
    const materials = expectedMaterialsForTasks(tx, batch);
    for (const occurrence of batch) {
      for (const line of materials.get(occurrence.id)!) {
        const rows = demand.get(line.partId) ?? [];
        rows.push({
          kind: occurrence.source,
          occurrenceId: occurrence.id,
          title: occurrence.title,
          dueDate: occurrence.dueDate,
          qtyMilli: line.qtyMilli,
          isRequired: line.isRequired,
        });
        demand.set(line.partId, rows);
      }
    }
  }

  // Fold the complete history into today's shelf quantity, plus one net movement per future
  // delivery day. A later receipt can cover a later task without appearing on today's shelf.
  const day = sql<string>`max(${stockTransaction.occurredLocalDate}, ${today})`;
  const stockByPart = new Map<string, Map<string, number>>();
  for (const movement of tx.select({
    partId: stockTransaction.partId, day,
    quantity: sql<number>`sum(${stockTransaction.qtyMilli})`,
  }).from(stockTransaction).where(lte(stockTransaction.occurredLocalDate, horizonEnd))
    .groupBy(stockTransaction.partId, day).all()) {
    const days = stockByPart.get(movement.partId) ?? new Map<string, number>();
    days.set(movement.day, movement.quantity);
    stockByPart.set(movement.partId, days);
  }
  const parts = tx.select().from(part).orderBy(asc(part.name), asc(part.id)).all();

  const requests = new Map(tx.select().from(shoppingRequest).all().map(row => [row.partId, row]));
  const out: ReorderSuggestion[] = [];
  for (const row of parts) {
    if (row.archivedAtMs !== null) continue;
    // A `not_stocked` kit is a pure bill-of-materials definition — there is nothing to reorder.
    if (row.stockMode !== "stocked") continue;

    const demandSources = demand.get(row.id) ?? [];
    let requiredCount = 0;
    let expectedDemandMilli = 0;
    let optionalMilli = 0;
    const days = stockByPart.get(row.id) ?? new Map<string, number>();
    const onHandMilli = days.get(today) ?? 0;
    for (const task of demandSources) {
      if (!task.isRequired) {
        optionalMilli += task.qtyMilli;
        continue;
      }
      requiredCount++;
      expectedDemandMilli += task.qtyMilli;
      const due = task.dueDate < today ? today : task.dueDate;
      days.set(due, (days.get(due) ?? 0) - task.qtyMilli);
    }
    let projectedBalanceMilli = 0;
    let shortageMilli = 0;
    let shortageDay = today;
    for (const date of [...days.keys()].sort()) {
      projectedBalanceMilli += days.get(date)!;
      if (-projectedBalanceMilli > shortageMilli) {
        shortageMilli = -projectedBalanceMilli;
        shortageDay = date;
      }
    }
    const scheduledMilli = projectedBalanceMilli + expectedDemandMilli - onHandMilli;
    const threshold = row.reorderThresholdMilli;

    const restock =
      shortageMilli > 0 || (threshold !== null && projectedBalanceMilli < threshold);

    const target = row.reorderTargetMilli ?? threshold ?? 0;
    const request = requests.get(row.id);
    const restockMilli = restock ? Math.max(shortageMilli, target - projectedBalanceMilli) : 0;
    // The same purchase can cover the shopping request and the stock forecast.
    const requiredMilli = Math.max(restockMilli, request?.remainingMilli ?? 0);
    // Older policies and tasks may contain fractions. Keep their exact demand
    // and balance, and round only what the household can actually buy.
    const suggestedOrderMilli = row.trackingMode === "discrete"
      ? Math.ceil(requiredMilli / 1000) * 1000 : requiredMilli;
    const suggest = suggestedOrderMilli > 0;

    const fragments: string[] = [
      `${quantityLabel(onHandMilli, row.unit, row.isKit)} left`,
    ];
    if (scheduledMilli !== 0) {
      fragments.push(`${quantityLabel(Math.abs(scheduledMilli), row.unit, row.isKit)} ${scheduledMilli > 0 ? "due in" : "due out"} within ${horizonDays} days`);
    }
    if (requiredCount > 0) {
      const taskWord = requiredCount === 1 ? "task" : "tasks";
      const need = requiredCount === 1 ? "needs" : "need";
      fragments.push(
        `${requiredCount} ${taskWord} in ${horizonDays} days ${need} ` +
          quantityLabel(expectedDemandMilli, row.unit, row.isKit),
      );
    }
    if (optionalMilli > 0) {
      fragments.push(`${quantityLabel(optionalMilli, row.unit, row.isKit)} optional (excluded)`);
    }
    if (shortageMilli > 0 && shortageMilli > -projectedBalanceMilli) {
      fragments.push(`short by ${quantityLabel(shortageMilli, row.unit, row.isKit)} on ${shortageDay}`);
    } else if (projectedBalanceMilli < 0) {
      fragments.push(`short by ${quantityLabel(-projectedBalanceMilli, row.unit, row.isKit)}`);
    } else if (threshold !== null && projectedBalanceMilli < threshold) {
      fragments.push(
        `below the reorder threshold of ${quantityLabel(threshold, row.unit, row.isKit)}`,
      );
    }
    if (request) {
      fragments.unshift(`One-time request for ${quantityLabel(request.remainingMilli, row.unit, row.isKit)}`);
    }
    if (suggest && row.leadTimeDays !== null) {
      fragments.push(`lead time ${row.leadTimeDays} days`);
    }

    out.push({
      partId: row.id,
      partName: row.name,
      unit: row.unit,
      isKit: row.isKit,
      onHandMilli,
      expectedDemandMilli,
      projectedBalanceMilli,
      reorderThresholdMilli: threshold,
      reorderTargetMilli: row.reorderTargetMilli,
      leadTimeDays: row.leadTimeDays,
      suggest,
      suggestedOrderMilli,
      request: request ? { remainingMilli: request.remainingMilli, version: request.version } : null,
      reason: fragments.join(", "),
      demandSources,
    });
  }

  return out;
}

/** Just the rows worth acting on. */
export function partsToReorder(tx: Db, options: ReorderOptions): ReorderSuggestion[] {
  return reorderSuggestions(tx, options).filter((row) => row.suggest);
}
