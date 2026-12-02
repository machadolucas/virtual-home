import type { DatePrecision } from "@/db/schema";
import type { StoredInstallationDate } from "@/domain/installationDate";
import { isValidLocalDate } from "@/domain/time";

export type { StoredInstallationDate } from "@/domain/installationDate";

export const INSTALLATION_MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December",
] as const;

type InstallationDateMode = DatePrecision | "";
type MonthDraft = { year: string; month: string };

export interface InstallationDateDraft {
  mode: InstallationDateMode;
  exact: string | null;
  month: MonthDraft | null;
  year: string | null;
}

function monthlyDate({ year, month }: MonthDraft): string {
  return `${year}-${month}-01`;
}

function annualDate(year: string): string {
  return `${year}-01-01`;
}

function monthOf(date: string): MonthDraft {
  return { year: date.slice(0, 4), month: date.slice(5, 7) };
}

export function startInstallationDate(
  { installedOn, installedOnPrecision }: StoredInstallationDate,
): InstallationDateDraft {
  const mode = installedOnPrecision ?? (installedOn ? "exact" : "");
  return {
    mode,
    exact: mode === "exact" ? installedOn ?? "" : null,
    month: mode === "month" ? monthOf(installedOn ?? "") : null,
    year: mode === "year" ? installedOn?.slice(0, 4) ?? "" : null,
  };
}

/** A change can carry known parts of a date forward; increasing precision always needs input. */
export function switchInstallationDate(
  draft: InstallationDateDraft,
  mode: InstallationDateMode,
): InstallationDateDraft {
  const next = { ...draft, mode };
  const exact = draft.exact ?? "";
  if (mode === "month" && draft.month === null && draft.mode === "exact" && isValidLocalDate(exact)) {
    next.month = monthOf(exact);
  }
  if (mode === "year" && draft.year === null) {
    if (draft.mode === "exact" && isValidLocalDate(exact)) next.year = exact.slice(0, 4);
    if (draft.mode === "month" && draft.month && isValidLocalDate(monthlyDate(draft.month))) {
      next.year = draft.month.year;
    }
  }
  return next;
}

type InstallationDateReading =
  | { value: StoredInstallationDate; error: null }
  | { value: null; error: string };

function installationDateInput(draft: InstallationDateDraft): string {
  switch (draft.mode) {
    case "exact": return draft.exact ?? "";
    case "month": return draft.month ? monthlyDate(draft.month) : "";
    case "year": return draft.year ? annualDate(draft.year) : "";
    default: return "";
  }
}

export function readInstallationDate(
  draft: InstallationDateDraft,
  saved: StoredInstallationDate,
): InstallationDateReading {
  const initial = startInstallationDate(saved);
  const date = installationDateInput(draft);
  // Compare only the active fields. Legacy records can have an anchor day other than the first,
  // have no precision, or have a precision even without a date. An unrelated edit keeps the pair.
  if (draft.mode === initial.mode && date === installationDateInput(initial)) {
    return { value: saved, error: null };
  }
  if (draft.mode === "" || draft.mode === "unknown") {
    return { value: { installedOn: null, installedOnPrecision: draft.mode || null }, error: null };
  }

  if (!isValidLocalDate(date) || date.startsWith("0000-")) {
    const expected = { exact: "an exact date", month: "a month and four-digit year", year: "a four-digit year" };
    return { value: null, error: `Enter ${expected[draft.mode]}, or select Not recorded.` };
  }
  return { value: { installedOn: date, installedOnPrecision: draft.mode }, error: null };
}

export function installationDateLabel({ installedOn, installedOnPrecision }: StoredInstallationDate): string {
  if (installedOnPrecision === "unknown") return "Unknown";
  if (!installedOn) return "Not recorded";
  if (installedOnPrecision === "year") return installedOn.slice(0, 4);
  if (installedOnPrecision === "month") {
    const { year, month } = monthOf(installedOn);
    const label = INSTALLATION_MONTHS[Number(month) - 1];
    return label ? `${label} ${year}` : "Not recorded";
  }
  return installedOn;
}
