import { describe, expect, it } from "vitest";
import { intervalForExcerpt, manualReminders, repeatInTitle } from "@/features/maintenance/excerptInterval";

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

describe("reminders found on an open page", () => {
  it.each([
    ["Vaihda suodattimet kuuden kuukauden välein.", "Vaihda suodattimet", 6, "month"],
    ["Puhdista rasvasuodatin kerran kuukaudessa.", "Puhdista rasvasuodatin", 1, "month"],
    ["Testaa palovaroitin viikoittain.", "Testaa palovaroitin", 1, "week"],
    ["Tarkista venttiilit 14 päivän välein.", "Tarkista venttiilit", 14, "day"],
    ["Change the air filters once a year.", "Change the air filters", 1, "year"],
    ["Every month, clean the grille.", "Clean the grille", 1, "month"],
  ] as const)("reads a complete instruction in %s", (instruction, text, every, unit) => {
    expect(manualReminders(instruction)).toEqual([{ text, interval: { every, unit }, instruction }]);
    expect(intervalForExcerpt(instruction, instruction)).toEqual({ every, unit });
  });

  it("handles wrapped lines and keeps the source wording for review", () => {
    expect(manualReminders("Service. Clean the filter\nevery two weeks. Inspect the valve every month.").map(row => row.instruction))
      .toEqual(["Clean the filter every two weeks.", "Inspect the valve every month."]);
  });

  it.each([
    "Every 30 days.",
    "Vaihda suodattimet 3–6 kuukauden välein.",
    "Vaihda suodattimet kuuden kuukauden välein tai tarvittaessa.",
    "Älä puhdista suodatinta kerran kuukaudessa.",
    "Testaa palovaroitin viikoittain. Vain tarvittaessa.",
    "Vain kesällä. Puhdista suodatin kerran kuukaudessa.",
    "Only for dusty rooms. Change the filter every week.",
    "Clean the filter every month. Or after 100 operating hours.",
    "Replace filters every year. Replace filters every three months.",
    "Clean the filter every 3 months if dusty.",
    "Check the fan every 4 weeks. Do not follow this procedure in winter.",
  ])("omits a bare interval or uncertain instruction in %s", text => {
    expect(manualReminders(text)).toEqual([]);
  });
});

describe("Finnish maintenance guidance", () => {
  it("keeps a range and qualified follow-up visible without silently picking a frequency", () => {
    const source = "Suositellaan suodatinten vaihtamista 2 – 4 kk välein. Jos käytät pitkää väliä, tarkista pinta.";
    const [option] = manualReminders(source);
    expect(option?.instruction).toBe(source);
    expect(option?.choices?.map(choice => choice.every)).toEqual([2, 3, 4]);
    expect(intervalForExcerpt(source, source)).toBeNull();
  });
  it("recognizes an annual replacement and flags an approximate interval for review", () => {
    const source = "Tiiviste pitää vaihtaa vuoden välein. Puhallin puhdistetaan noin kolmen viikon välein.";
    const [annual, approximate] = manualReminders(source);
    expect(annual).toMatchObject({ text: "Vaihda tiiviste", interval: { every: 1, unit: "year" } });
    expect(approximate?.choices).toEqual([{ every: 3, unit: "week" }]);
  });
  it.each([
    "Älä vaihda tiivistettä. Tiiviste vaihdetaan 5 kk välein.",
    "Paristo vaihdetaan 5–2 kk välein.",
    "Tiiviste vaihdetaan 3- kuukauden välein.",
    "Puhallin puhdistetaan jos mahdollista 4 kk välein.",
    "Tiiviste vaihdetaan vuoden välein. Tai kun se vaurioituu.",
  ])("ignores uncertain or negated wording: %s", source => expect(manualReminders(source)).toEqual([]));
});

describe("an interval typed into a task title", () => {
  it.each([
    [" Replace the ventilation filters every three months. ", "Replace the ventilation filters", 3, "month"],
    ["Check HVAC 2 weekly", "Check HVAC 2", 1, "week"],
    ["Puhdista liesituuletin kerran kuukaudessa", "Puhdista liesituuletin", 1, "month"],
    ["Vaihda suodattimet kuuden kuukauden välein", "Vaihda suodattimet", 6, "month"],
    ["Check gate once a year", "Check gate", 1, "year"],
  ])("%s leaves the user's wording intact", (title, text, every, unit) => {
    expect(repeatInTitle(title)).toEqual({ text, interval: { every, unit } });
  });

  it.each([
    "Clean the filter", "every 3 months", "Every month, clean the filter", "Don't test every year",
    "Check every 2–3 weeks", "If dusty clean every 2 weeks", "Check yearly or monthly", "Clean once a day or every week",
    "Clean about every week", "Check every 0 months", "Ei puhdistusta kuukausittain", "Tarkista noin kuuden kuukauden välein",
  ])("leaves %s alone", (title) => expect(repeatInTitle(title)).toBeNull());
});
