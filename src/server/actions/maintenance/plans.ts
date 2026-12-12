"use server";

import { redirect, RedirectType } from "next/navigation";
import { bindOperation } from "@/server/operations/web";
import * as operations from "@/server/operations/maintenance/plans";

export const startManualSchedules = bindOperation(operations.startManualSchedules, false);
export const createPlan = bindOperation(operations.createPlan, false);
export const updatePlan = bindOperation(operations.updatePlan, false);
export const seedPlan = bindOperation(operations.seedPlan, false);
export const cancelPlanAction = bindOperation(operations.cancelPlanAction, false);
export const generateNextOccurrence = bindOperation(operations.generateNextOccurrence, false);
export const previewSchedule = bindOperation(operations.previewSchedule, false);

export async function createPlanAndOpen(input: unknown, openFirstTask: boolean) {
  const result = await createPlan(input);
  if (!result.ok) return result;
  const { planId, firstOccurrenceId } = result.data;
  // The same server action refreshes related records and opens the saved work. A separate
  // client push can lose to a refresh of the creation form in the intercepted record slot.
  redirect(openFirstTask === true && firstOccurrenceId ? `/tasks/${firstOccurrenceId}` : `/plans/${planId}`, RedirectType.push);
}
