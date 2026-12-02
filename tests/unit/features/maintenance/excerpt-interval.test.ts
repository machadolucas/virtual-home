import { describe, expect, it } from "vitest";
import { intervalForExcerpt } from "@/features/maintenance/excerptInterval";

describe("an explicitly selected interval from a manual", () => {
  it.each([
    ["Clean the filter every three months.", 3, "month"],
    ["Every 3 months, clean the inlet filter.", 3, "month"],
    ["Replace your air filters every twelve weeks.", 12, "week"],
    ["Every one year, test the alarm.", 1, "year"],
    ["Every 30 days", 30, "day"],
  ])("offers the literal quantity and unit for %s", (text, every, unit) => {
    expect(intervalForExcerpt(String(text), String(text))).toEqual({ every, unit });
  });

  it.each([
    "Clean the filter every 3 months or after 250 operating hours.",
    "Clean the filter every three months, whichever comes first.",
    "Clean the filter every 60 run-hours.",
    "Clean the filter every 90 cycles.",
    "Do not clean the filter every 3 months.",
    "Never replace the filter every three months.",
    "Clean the filter at least every three months.",
    "Clean the filter every 3–6 months.",
    "Clean the filter every three to six months.",
    "Clean the filter every 3 months or every 6 months.",
    "Clean the filter every three months unless it is dusty.",
    "Every 3 months, inspect the filter if the system is in use.",
    "In winter, clean the filter every three months.",
    "Inspect the filter every May or after replacement.",
    "Every 0 days", "Every 1.5 months", "Every 2 month", "Every other month",
  ])("leaves %s to the member", text => {
    expect(intervalForExcerpt(text, text)).toBeNull();
  });

  it("checks surrounding page words before offering a partially highlighted rule", () => {
    const phrase = "Clean the filter every 3 months";
    for (const source of [
      `Do not ${phrase}.`,
      `If dusty,\n${phrase}.`,
      `${phrase} or after 250 operating hours, whichever comes first.`,
      `${phrase}. Whichever comes first.`,
      `${phrase}. 250 operating hours maximum.`,
      `${phrase}.\n${phrase} in winter.`,
      "Different page.", undefined,
    ]) expect(intervalForExcerpt(phrase, source)).toBeNull();
    expect(intervalForExcerpt("every 3 months", `${phrase} or after 250 hours.`)).toBeNull();
    expect(intervalForExcerpt(phrase, "Care instructions.\nClean the filter\nevery 3 months.\nInspect the housing."))
      .toEqual({ every: 3, unit: "month" });
  });
});
