import "server-only";
import { and, asc, inArray, isNull } from "drizzle-orm";
import { readTx, type Db } from "@/db/client";
import type { SystemStatus } from "@/db/schema/assets";
import { maintenanceOccurrence as task, maintenancePlan as plan } from "@/db/schema/maintenance";
import { describeStoredRule } from "@/domain/recurrence";
import type { LocalDate } from "@/domain/time";
import { describeDue, formatDate } from "@/features/maintenance/dueDate";
import { plansWaitingForStart } from "./planSetup";
import { readGenerationNote } from "./today";

export interface SystemWork {
  tasks: { id: string; title: string; due: string }[];
  schedules: { id: string; title: string; recurrence: string; paused: boolean; needsSetup: boolean }[];
}

/** Each task keeps its original target even if the schedule has since moved to another system. */
export function readSystemWork(
  db: Db,
  systems: readonly { id: string; status: SystemStatus }[],
  today: LocalDate,
): Map<string, SystemWork> {
  const work = new Map<string, SystemWork>();
  const active = new Set<string>();
  for (const system of systems) {
    work.set(system.id, { tasks: [], schedules: [] });
    if (system.status === "active") active.add(system.id);
  }
  if (!work.size) return work;
  const ids = [...work.keys()];

  return readTx(db, tx => {
    // An equipment target takes precedence over any additional system context.
    const tasks = tx.select({
      id: task.id, title: task.title, systemId: task.systemId,
      dueDate: task.dueDate, generationNoteJson: task.generationNoteJson,
    }).from(task)
      .where(and(inArray(task.systemId, ids), isNull(task.assetId), inArray(task.status, ["pending", "due"])))
      .orderBy(asc(task.dueDate), asc(task.title), asc(task.id)).all();
    for (const row of tasks) {
      if (row.systemId === null) continue;
      const note = readGenerationNote(row.generationNoteJson);
      const approximate = note.anchorPrecision === "approx" || note.anchorSource === "baseline_approx";
      work.get(row.systemId)!.tasks.push({
        id: row.id, title: row.title,
        due: approximate && row.dueDate >= today ? `About ${formatDate(row.dueDate)}` : describeDue(row.dueDate, today, { approximate }),
      });
    }

    const plans = tx.select({
      id: plan.id, title: plan.title, systemId: plan.systemId, status: plan.status,
      scheduleKind: plan.scheduleKind, recurrenceJson: plan.recurrenceJson,
      scheduleAnchorSource: plan.scheduleAnchorSource, scheduleAnchorDate: plan.scheduleAnchorDate,
    }).from(plan)
      .where(and(inArray(plan.systemId, ids), inArray(plan.status, ["active", "paused"]),
        inArray(plan.scheduleKind, ["interval_from_completion", "fixed_calendar", "seasonal_window"])))
      .orderBy(asc(plan.title), asc(plan.id)).all();
    const waiting = plansWaitingForStart(tx, plans.filter(row => row.systemId !== null && active.has(row.systemId)));
    for (const row of plans) {
      if (row.systemId === null) continue;
      work.get(row.systemId)!.schedules.push({
        id: row.id, title: row.title, recurrence: describeStoredRule(row.recurrenceJson),
        paused: row.status === "paused", needsSetup: waiting.has(row.id),
      });
    }
    return work;
  });
}
