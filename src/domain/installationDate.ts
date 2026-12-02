import type { DatePrecision } from "@/db/schema/assets";
import { isValidLocalDate } from "./time";

export interface StoredInstallationDate {
  installedOn: string | null;
  installedOnPrecision: DatePrecision | null;
}

/** Older equipment can store a known day without a separate precision flag. */
export function exactInstallationDay({ installedOn, installedOnPrecision }: StoredInstallationDate): string | null {
  if (installedOnPrecision !== null && installedOnPrecision !== "exact") return null;
  return installedOn && isValidLocalDate(installedOn) && !installedOn.startsWith("0000-") ? installedOn : null;
}
