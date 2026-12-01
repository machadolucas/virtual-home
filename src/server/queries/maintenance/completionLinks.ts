import { completion, maintenanceOccurrence, type CompletionOutcome, type CompletionPrecision } from "@/db/schema";
import { recordedOutcome, recordedWhen } from "@/features/maintenance/recordedWork";

/** Projection shared by related records and the project picker. */
export const completionLinkFields = {
  id: completion.id,
  title: maintenanceOccurrence.title,
  date: completion.completedLocalDate,
  atMs: completion.completedAtMs,
  precision: completion.completedAtPrecision,
  outcome: completion.outcome,
  voidedAtMs: completion.voidedAtMs,
};

export function describeCompletionLink(row: {
  id: string; title: string; date: string; atMs: number;
  precision: CompletionPrecision; outcome: CompletionOutcome; voidedAtMs: number | null;
}, tz: string) {
  const when = recordedWhen(row.precision, row.date, row.atMs, tz);
  const status = recordedOutcome(row.outcome, row.voidedAtMs);
  return { href: `/history/completions/${row.id}` as const, when, status, label: `${row.title} · ${when} · ${status}` };
}
