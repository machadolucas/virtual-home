import { describe, expect, it } from "vitest";
import { readWrittenSteps } from "@/features/maintenance/writtenSteps";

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
