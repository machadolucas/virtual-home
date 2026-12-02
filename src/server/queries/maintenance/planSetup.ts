import "server-only";
import { and, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { maintenanceOccurrence, type maintenancePlan } from "@/db/schema/maintenance";
import { parseRecurrenceRule } from "@/domain/recurrence";

type SetupPlan = Pick<typeof maintenancePlan.$inferSelect,
  "id" | "status" | "scheduleAnchorSource" | "scheduleAnchorDate" | "scheduleKind" | "recurrenceJson">;

export function needsPlanStartingPoint(plan: SetupPlan, hasScheduledWork: boolean): boolean {
  if (hasScheduledWork || plan.status === "cancelled" || plan.scheduleAnchorSource !== "none" ||
      plan.scheduleAnchorDate !== null || plan.scheduleKind === "condition") return false;
  try {
    return parseRecurrenceRule(plan.recurrenceJson).kind !== "condition";
  } catch {
    // The plan reader can explain an unreadable rule, but cannot open the setup editor for it.
    return false;
  }
}

/** Callers supply plans with an eligible target. Check work by plan ID because an open task can
 * still belong to the previous unit. A closed one-time task remains history even without an anchor. */
export function plansWaitingForStart(db: Db, plans: SetupPlan[]): Set<string> {
  const candidates = plans.filter(plan => needsPlanStartingPoint(plan, false));
  const waiting = new Set(candidates.map(plan => plan.id));
  if (!waiting.size) return waiting;
  const once = candidates.filter(plan => plan.scheduleKind === "one_off").map(plan => plan.id);
  // Keep the plan-ID restriction outside the alternatives. Each branch can seek by plan ID,
  // including terminal one-off work. The literal open predicate also matches ux_occ_open_per_plan.
  const open = sql`${maintenanceOccurrence.status} in ('pending', 'due')`;
  const work = db.selectDistinct({ planId: maintenanceOccurrence.planId }).from(maintenanceOccurrence)
    .where(and(inArray(maintenanceOccurrence.planId, [...waiting]),
      once.length ? or(open, inArray(maintenanceOccurrence.planId, once)) : open)).all();
  for (const task of work) if (task.planId !== null) waiting.delete(task.planId);
  return waiting;
}
