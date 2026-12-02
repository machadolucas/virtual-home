import { describe, expect, it } from "vitest";
import { groupWrappedNumberedSteps, readWrittenSteps } from "@/features/maintenance/writtenSteps";

describe("written instructions", () => {
  it("keeps list order, decimal measurements and the full text of a long step", () => {
    const long = "Read the label. " + "Record the full reference number. ".repeat(9).trim();
    expect(readWrittenSteps(`1. Open the cover\r\n\r\n• 0.5 litres per fill\n3) ${long}\n4.   `)).toEqual({
      error: null, steps: [
        { title: "Open the cover", bodyMd: null },
        { title: "0.5 litres per fill", bodyMd: null },
        { title: "Read the label.", bodyMd: long },
      ],
    });
  });
  it("validates the visible list with any existing steps and keeps long unbroken words", () => {
    const text = "🌿".repeat(900);
    const step = readWrittenSteps(text).steps[0]!;
    expect(step.title.endsWith("…")).toBe(true);
    expect(step.title).toBe(step.title.toWellFormed());
    expect(step.bodyMd).toBe(text);
    expect(readWrittenSteps("one more", 59).error).toBeNull();
    expect(readWrittenSteps("one more", 60).error).toMatch(/60 steps/);
    expect(readWrittenSteps("a".repeat(4001)).error).toMatch(/4,000/);
  });
});

describe("opt-in grouping of numbered steps", () => {
  it("keeps every marker, measurement and word when reflowing a list", () => {
    const source = "  4) Pour\r\n0.5 litres of water.\r\n\r\n  5) Tighten to 2.5\r\nN·m.\r\n  6) Set to\r\n1.2 bar.";
    const group = groupWrappedNumberedSteps(source);
    expect(group).toEqual({ count: 3, text: "4) Pour 0.5 litres of water.\n5) Tighten to 2.5 N·m.\n6) Set to 1.2 bar." });
    expect(readWrittenSteps(group!.text).steps.map(step => step.title)).toEqual([
      "Pour 0.5 litres of water.", "Tighten to 2.5 N·m.", "Set to 1.2 bar.",
    ]);
    expect(readWrittenSteps(source).steps).toHaveLength(6);
    expect(groupWrappedNumberedSteps(group!.text)).toBeNull();
  });

  it.each([
    "Check the cover\nfirst.\nMeasure clearance.",
    "Preparation\n1. Open the\ncover.\n2. Close it.",
    "1. Open the\ncover.",
    "1. Open the cover.\n2. Close it.",
    "1. Open the\ncover.\n3. Close it.",
    "1. Open the\ncover.\n1. Close it.",
    "1. Open the\ncover.\n2) Close it.",
    "1. Open the\ncover.\n  2. Close it.",
    "1. Open the cover.\nseparate paragraph\n2. Close it.",
    "1. Open the\n\ncover.\n2. Close it.",
    "1. Open the filter-\ncover.\n2. Close it.",
    "1. Open the\na) cover\n2. Close it.",
    "1. Open the\n- left cover\n2. Close it.",
    "1. Open the\n1.1 remove cover\n2. Close it.",
    "1. Open the\n2.1. seal inspection\n2. Close it.",
    "1. Open the\nwarning: isolate power\n2. Close it.",
    "1. Open the\ncover.\n2.",
    "0.5 litres of water\n1.0 litre of oil\n2.0 litres of fuel",
  ])("leaves ambiguous, unnumbered or already separated text untouched: %s", source => {
    expect(groupWrappedNumberedSteps(source)).toBeNull();
  });

  it("offers only results that fit the existing editor and preserves long step details", () => {
    const atLimit = "a".repeat(3998) + "\nb";
    expect(groupWrappedNumberedSteps(`10)  ${atLimit}\n11) Finish.`)?.count).toBe(2);
    expect(groupWrappedNumberedSteps(`10)  ${atLimit}c\n11) Finish.`)).toBeNull();
    const long = "1. Inspect the part and record " + "all readings ".repeat(18).trim();
    const source = long + "\nfor the final report.\n2. Refit the cover.";
    const group = groupWrappedNumberedSteps(source, 58)!;
    expect(group.count).toBe(2);
    expect(readWrittenSteps(group.text).steps[0]?.bodyMd).toBe(long.slice(3) + " for the final report.");
    expect(groupWrappedNumberedSteps(source, 59)).toBeNull();
    expect(groupWrappedNumberedSteps("1. " + "x".repeat(3999) + "\nyz\n2. Close it.")).toBeNull();
  });
});
