import { describe, expect, it } from "vitest";
import {
  installationDateLabel,
  readInstallationDate,
  startInstallationDate,
  switchInstallationDate,
  type StoredInstallationDate,
} from "@/features/assets/installationDate";

const empty: StoredInstallationDate = { installedOn: null, installedOnPrecision: null };

describe("installation date precision", () => {
  const legacyDates: StoredInstallationDate[] = [
    { installedOn: "2022-05-23", installedOnPrecision: null },
    { installedOn: "2022-05-23", installedOnPrecision: "month" },
    { installedOn: "2022-05-23", installedOnPrecision: "year" },
    { installedOn: "2022-05-23", installedOnPrecision: "unknown" },
    { installedOn: null, installedOnPrecision: "unknown" },
    { installedOn: null, installedOnPrecision: "month" },
    empty,
  ];
  it.each(legacyDates)("returns an unchanged stored pair for an unrelated edit (%j)", (saved) => {
    expect(readInstallationDate(startInstallationDate(saved), saved).value).toBe(saved);
  });

  it("uses a calendar anchor for newly entered periods while formatting only what is known", () => {
    const draft = startInstallationDate(empty);
    const year = readInstallationDate({ ...draft, mode: "year", year: "2022" }, empty).value;
    const month = readInstallationDate(
      { ...draft, mode: "month", month: { year: "2022", month: "05" } }, empty,
    ).value;
    expect(year).toEqual({ installedOn: "2022-01-01", installedOnPrecision: "year" });
    expect(month).toEqual({ installedOn: "2022-05-01", installedOnPrecision: "month" });
    expect(installationDateLabel(year!)).toBe("2022");
    expect(installationDateLabel(month!)).toBe("May 2022");
    expect(installationDateLabel({ installedOn: "2022-05-23", installedOnPrecision: "month" })).toBe("May 2022");
    expect(installationDateLabel({ installedOn: "2022-05-23", installedOnPrecision: null })).toBe("2022-05-23");
    expect(installationDateLabel({ installedOn: "2022-05-23", installedOnPrecision: "unknown" })).toBe("Unknown");
    expect(installationDateLabel(empty)).toBe("Not recorded");
  });

  it("carries known parts into a broader mode and keeps the original exact draft on return", () => {
    const saved: StoredInstallationDate = { installedOn: "2024-02-29", installedOnPrecision: "exact" };
    const exact = startInstallationDate(saved);
    const monthly = switchInstallationDate(exact, "month");
    expect(readInstallationDate(monthly, saved).value).toEqual({
      installedOn: "2024-02-01", installedOnPrecision: "month",
    });
    const annual = switchInstallationDate(monthly, "year");
    expect(annual.year).toBe("2024");
    expect(readInstallationDate(switchInstallationDate(annual, "exact"), saved).value).toBe(saved);
  });

  it("requires a real date when sharpening precision or clearing just a date field", () => {
    const saved: StoredInstallationDate = { installedOn: "2024-02-25", installedOnPrecision: "month" };
    const monthly = startInstallationDate(saved);
    const exact = switchInstallationDate(monthly, "exact");
    expect(exact.exact).toBeNull();
    expect(readInstallationDate(exact, saved).error).toMatch(/Enter an exact date/);
    expect(readInstallationDate({ ...exact, exact: "2023-02-29" }, saved).error).toBeTruthy();
    expect(readInstallationDate({ ...monthly, month: { year: "", month: "02" } }, saved).error)
      .toMatch(/Enter a month and four-digit year/);
    expect(readInstallationDate(switchInstallationDate(exact, "month"), saved).value).toBe(saved);
    expect(readInstallationDate(switchInstallationDate(exact, ""), saved).value).toEqual(empty);
    expect(readInstallationDate(switchInstallationDate(exact, "unknown"), saved).value).toEqual({
      installedOn: null, installedOnPrecision: "unknown",
    });
  });
});
