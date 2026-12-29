import { describe, expect, it } from "vitest";
import { titleTargetMatcher } from "@/features/maintenance/titleTarget";

describe("a maintenance target named in the title", () => {
  const lamp = { value: "asset:lamp", label: "Yard lamp", hint: "Outside" };
  const system = { value: "system:water", label: "Lämpö 2" };
  const match = titleTargetMatcher([lamp, system]);

  it("returns the original option for a complete name amid instructions or punctuation", () => {
    expect(match("Inspect YÁRD  lamp every three months")).toBe(lamp);
    expect(match("Puhdista (LAMPO\t2).")).toBe(system);
    expect(match("Yard lamp: check wiring")).toBe(lamp);
  });

  it("keeps punctuation inside the label literal", () => {
    const pump = { value: "asset:pump", label: "Pump A+B (1.2)" };
    const find = titleTargetMatcher([pump]);
    expect(find("Inspect Pump A+B (1.2), then flush")).toBe(pump);
    expect(find("Inspect Pump AAAB 112")).toBeUndefined();
    expect(find("Inspect Pump A B (1.2)")).toBeUndefined();
  });

  it("does not match the tail of a number at the start of a label", () => {
    const pump = { value: "asset:pump", label: "2 kW pump" };
    const find = titleTargetMatcher([pump]);
    expect(find("Inspect 2 kW pump")).toBe(pump);
    expect(find("Inspect 12 kW pump")).toBeUndefined();
    expect(find("Inspect 1.2 kW pump")).toBeUndefined();
  });

  it.each([
    "", "Backyard lamp", "Yard lamps", "Yard lampö", "Yard lamp_1", "Lamp in yard",
    "Check yard wall lamp", "Lämpö 20", "Lämpö 2a", "Lämpö 2.5", "Lämpö 2,5",
    "Inspect Yard lamp and Lämpö 2", "Check Yard lamp, then reset Yard lamp",
  ])("offers nothing for %s", title => {
    expect(match(title)).toBeUndefined();
  });

  it.each(["YÁRD  lamp", "Lamp", "Yard", "Lamp fixture"])(
    "rejects a second or overlapping name %s regardless of catalog order", label => {
      const other = { value: "system:lights", label };
      for (const options of [[lamp, other], [other, lamp]]) {
        expect(titleTargetMatcher(options)("Check yard lamp fixture")).toBeUndefined();
      }
    },
  );

  it("ignores places, hints, empty labels and short or numeric codes", () => {
    const find = titleTargetMatcher([
      lamp,
      { value: "location:room", label: "Bathroom" },
      { value: "property:whole", label: "Whole property" },
      ...["", " ", "A", "B.2", "365", "---"].map(label => ({ value: "asset:code", label })),
    ]);
    expect(find("Bathroom A B.2 --- Whole property Outside every 365 days")).toBeUndefined();
    expect(find("Outside: inspect Yard lamp every 365 days")).toBe(lamp);
  });
});
