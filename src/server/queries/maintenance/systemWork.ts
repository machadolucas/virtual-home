import "server-only";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { readTx, type Db } from "@/db/client";
import type { SystemStatus } from "@/db/schema/assets";
import { maintenanceOccurrence as task, maintenancePlan as plan, serviceBooking, type BookingStatus } from "@/db/schema/maintenance";
import { describeStoredRule } from "@/domain/recurrence";
import type { LocalDate } from "@/domain/time";
import { describeDue, formatDate } from "@/features/maintenance/dueDate";
import { sectionFor } from "@/features/maintenance/grouping";
import type { SystemMember, SystemRow } from "../assets/systems";
import { plansWaitingForStart } from "./planSetup";
import { readGenerationNote } from "./today";

export interface SystemWork {
  tasks: { id: string; title: string; due: string }[];
  schedules: { id: string; title: string; recurrence: string; paused: boolean; needsSetup: boolean }[];
}

function taskDue(row: { dueDate: LocalDate; generationNoteJson: string | null }, today: LocalDate) {
  const note = readGenerationNote(row.generationNoteJson);
  const approximate = note.anchorPrecision === "approx" || note.anchorSource === "baseline_approx";
  return approximate && row.dueDate >= today
    ? `About ${formatDate(row.dueDate)}` : describeDue(row.dueDate, today, { approximate });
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
      work.get(row.systemId)!.tasks.push({ id: row.id, title: row.title, due: taskDue(row, today) });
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

export interface MemberWork {
  attention: number;
  tasks: { id: string; member: SystemMember; title: string; detail: string; attention: boolean }[];
}

const bookingLabel: Record<BookingStatus, string> = {
  requested: "Visit requested", confirmed: "Visit booked", rescheduled: "Visit rescheduled",
  cancelled: "Visit cancelled", attended: "Visit recorded", no_show: "Missed visit",
};

/** Group open occurrences by the equipment's current memberships, independent of the plan's target. */
export function readMemberWork(
  db: Db,
  systems: readonly Pick<SystemRow, "id" | "status" | "members">[],
  today: LocalDate,
): Map<string, MemberWork> {
  const work = new Map<string, MemberWork>();
  const memberships = new Map<string, Map<string, SystemMember>>();
  for (const system of systems) {
    if (system.status !== "active") continue;
    for (const member of system.members) {
      if (member.replaced || (member.status !== "installed" && member.status !== "planned")) continue;
      const groups = memberships.get(member.assetId) ?? new Map<string, SystemMember>();
      groups.set(system.id, member);
      memberships.set(member.assetId, groups);
    }
  }
  if (!memberships.size) return work;

  const rows = db.select({
    id: task.id, title: task.title, assetId: task.assetId,
    dueDate: task.dueDate, generationNoteJson: task.generationNoteJson,
    source: task.source, status: task.status, priority: task.priority,
    assignmentMode: task.assignmentMode, assigneeUserId: task.assigneeUserId,
    blockedReason: task.blockedReason, serviceBookingId: task.serviceBookingId, booking: serviceBooking.status,
  }).from(task)
    .leftJoin(serviceBooking, and(eq(serviceBooking.id, task.serviceBookingId), eq(serviceBooking.occurrenceId, task.id)))
    .where(and(inArray(task.assetId, [...memberships.keys()]), inArray(task.status, ["pending", "due"])))
    .orderBy(asc(task.dueDate), asc(task.title), asc(task.id)).all();

  for (const row of rows) {
    if (row.assetId === null) continue;
    const section = sectionFor(row, today);
    const attention = section === "needs_attention" || section === "condition";
    const detail = [
      section === "condition" && "Condition alert",
      row.blockedReason !== null && "Blocked",
      row.booking ? bookingLabel[row.booking] : row.serviceBookingId !== null && "Check booking",
      taskDue(row, today),
    ].filter(Boolean).join(" · ");
    for (const [systemId, member] of memberships.get(row.assetId)!) {
      const group: MemberWork = work.get(systemId) ?? { attention: 0, tasks: [] };
      if (attention) group.attention++;
      group.tasks.push({ id: row.id, member, title: row.title, detail, attention });
      work.set(systemId, group);
    }
  }
  for (const group of work.values()) group.tasks.sort((a, b) => Number(b.attention) - Number(a.attention));
  return work;
}
