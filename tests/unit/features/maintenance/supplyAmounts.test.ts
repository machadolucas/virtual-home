import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  changeSupplyAmount, SupplyAmounts, validAmounts, type SupplyLine, type SupplyOption,
} from "@/features/maintenance/SupplyAmounts";

const filter: SupplyLine = {
  partId: "filter",
  partName: "Air filter",
  qtyMilli: 2000,
  isRequired: true,
  notes: "Change both at once",
  expectedUnit: { unit: "pcs", trackingMode: "discrete", isKit: false },
  pickedFor: { target: "asset:fan", label: "Fan", name: "Air filter", unit: "pcs", isKit: false },
};
const oil: SupplyLine = {
  partId: "oil",
  partName: "Oil",
  qtyMilli: 1000,
  isRequired: false,
  expectedUnit: { unit: "l", trackingMode: "measured" },
};

function render(materials: SupplyLine[], parts: SupplyOption[] = []) {
  return renderToStaticMarkup(createElement(SupplyAmounts, { materials, parts, limit: 40, onChange: () => {} }));
}

describe("supply amounts in plans and procedures", () => {
  it("edits a saved equipment quantity in place while preserving notes and target review", () => {
    const changed = changeSupplyAmount(filter, "4");
    expect(changed).toEqual({ ...filter, qtyMilli: 4000, amountText: "4" });
    expect(validAmounts([changed])).toBe(true);
    expect(filter.qtyMilli).toBe(2000);
    const html = render([changed]);
    expect(html).toContain("Quantity of Air filter, in pcs");
    expect(html).toContain("Change both at once");
    expect(html).toContain('value="4"');
  });

  it("keeps a decimal comma on screen while saving exact thousandths", () => {
    const changed = changeSupplyAmount(oil, "0,625");
    expect(changed).toEqual({ ...oil, qtyMilli: 625, amountText: "0,625" });
    expect(validAmounts([changed])).toBe(true);
    const html = render([changed]);
    expect(html).toContain('value="0,625"');
    expect(html).toContain("Optional supplies start at zero");
    expect(validAmounts([changeSupplyAmount(oil, "1 000 000")])).toBe(true);
    expect(validAmounts([changeSupplyAmount(oil, "0.001")])).toBe(true);
  });

  it.each(["", " ", "1,", "-1", "0", "0.0001", "1e2", "1 000 000,001"])(
    "keeps %j in the draft and blocks saving the previous amount", raw => {
      const invalid = changeSupplyAmount(oil, raw);
      expect(invalid.amountText).toBe(raw);
      expect(validAmounts([filter, invalid])).toBe(false);
      expect(validAmounts([filter, changeSupplyAmount(invalid, "1.5")])).toBe(true);
    },
  );

  it("accepts a legacy fraction only if it is unchanged or corrected to a whole unit", () => {
    const invalid = changeSupplyAmount(filter, "1.5");
    expect(validAmounts([invalid])).toBe(false);
    expect(render([invalid])).toContain("Use a whole number.");
    const saved = { ...filter, qtyMilli: 1500, savedQtyMilli: 1500, savedRequired: true };
    expect(validAmounts([saved])).toBe(true);
    expect(validAmounts([{ ...saved, isRequired: false }])).toBe(false);
    expect(validAmounts([changeSupplyAmount(saved, "2,5")])).toBe(false);
    expect(validAmounts([changeSupplyAmount(saved, "2")])).toBe(true);
  });

  it("keeps archived kits visible and removable even with no active catalog items", () => {
    const saved: SupplyLine = {
      ...filter, pickedFor: undefined, partName: "Seal set", archived: true,
      savedQtyMilli: 2000, savedRequired: true, expectedUnit: { unit: "pcs", isKit: true, trackingMode: "discrete" },
    };
    expect(changeSupplyAmount(saved, "3")).toBe(saved);
    expect(validAmounts([saved])).toBe(true);
    expect(validAmounts([{ ...saved, qtyMilli: 3000 }])).toBe(false);
    const html = render([saved]);
    expect(html).toContain("Archived");
    expect(html).toContain("2 kits");
    expect(html).toContain("Remove Seal set");
    expect(html).not.toContain("<input");
  });

  it("offers only new supplies and stops at the procedure limit", () => {
    const parts: SupplyOption[] = [{ value: "filter", label: "Air filter", unit: "pcs" }];
    expect(render([filter], parts)).toContain("All available supplies added.");
    const rows = Array.from({ length: 40 }, (_, i) => ({ ...oil, partId: String(i) }));
    expect(render(rows, parts)).toContain("Limit of 40 supplies reached.");
    expect(render(rows.slice(1), parts)).toContain("Choose a supply to add");
  });
});
