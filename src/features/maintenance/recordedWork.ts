import type { CompletionOutcome, CompletionPrecision } from "@/db/schema/maintenance";
import type { LocalDate } from "@/domain/time";
import { formatDate, formatInstant, formatMonth } from "./dueDate";

const outcomeLabels: Record<CompletionOutcome, string> = {
  done: "Done",
  done_with_issues: "Done, with something to watch",
  partial: "Partly done",
};

export function recordedOutcome(outcome: CompletionOutcome, voidedAtMs: number | null): string {
  return voidedAtMs === null ? outcomeLabels[outcome] : `Voided · ${outcomeLabels[outcome]}`;
}

const cancellationReasons: Readonly<Record<string, string>> = {
  plan_cancelled: "The maintenance plan was cancelled.",
  superseded_by_reopen: "An earlier task was reopened.",
  superseded_by_void: "The recorded work on an earlier task was voided.",
};

export function closureNote(status: string, reason: string | null): string | null {
  if (!reason || reason === status) return null;
  if (status === "skipped" && reason === "condition_recovered") return "The condition that prompted this task cleared.";
  if (status === "cancelled" && Object.hasOwn(cancellationReasons, reason)) return cancellationReasons[reason]!;
  return reason;
}

export function recordedWhen(precision: CompletionPrecision, date: LocalDate, atMs: number, tz: string): string {
  if (precision === "exact") return formatInstant(atMs, tz);
  return precision === "month" ? formatMonth(date) : formatDate(date);
}

export function recordedWho(
  members: readonly { id: string; name: string }[],
  performerId: string | null,
  providerName: string | null,
  recorderId: string | null,
): string {
  const who = providerName ?? members.find((member) => member.id === performerId)?.name ?? "Not recorded";
  if (recorderId === null || (providerName === null && recorderId === performerId)) return who;
  const recorder = members.find((member) => member.id === recorderId)?.name ?? "another member";
  return `${who} · logged by ${recorder}`;
}
