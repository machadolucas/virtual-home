/**
 * Material pre-fill and the short-line diff.
 *
 * This arithmetic decides whether the completion form asks the §5.3 question. Getting it wrong in
 * either direction is bad: too eager and the user is interrogated about stock that is fine, too
 * lax and the server refuses a form that looked ready.
 */
import { describe, expect, it } from "vitest";
import {
  addedSupplyDraft,
  changeQuantity,
  describeSource,
  describeStock,
  diffMaterials,
  formatQty,
  missingRequired,
  parseQty,
  prefillMaterials,
  qtyStep,
  resolutionsComplete,
  reviewSupplies,
  shortLines,
  submittedSupply,
  type CompletionSupply,
  type MaterialLine,
  type SupplyDraft,
} from "@/features/maintenance/materials";

function line(overrides: Partial<MaterialLine> & { partId: string }): MaterialLine {
  return {
    partName: `Part ${overrides.partId}`,
    spec: null,
    unit: "pcs",
    trackingMode: "discrete",
    expectedQtyMilli: 2000,
    isRequired: true,
    source: "plan",
    availableMilli: 5000,
    ...overrides,
  };
}

describe("prefillMaterials", () => {
  it("prefills required quantities", () => {
    const lines = [line({ partId: "filter", expectedQtyMilli: 2000 }), line({ partId: "seal", expectedQtyMilli: 1000 })];
    expect(prefillMaterials(lines)).toEqual([
      { partId: "filter", actualQtyMilli: 2000 },
      { partId: "seal", actualQtyMilli: 1000 },
    ]);
  });

  it("keeps an optional supply at zero until explicitly used", () => {
    const item = line({ partId: "seal", isRequired: false, availableMilli: 0, lotLabel: "A" });
    const initial = prefillMaterials([item])[0]!;
    expect(initial.actualQtyMilli).toBe(0);
    const draft = { item, quantity: String(initial.actualQtyMilli / 1000) };
    const first = reviewSupplies([draft], false)[0]!;
    expect(first).toMatchObject({ isShort: false, lotLabel: null, invalid: false });
    expect(submittedSupply(first)).toMatchObject({ expectedQtyMilli: 2000, actualQtyMilli: 0 });
    const chosen = changeQuantity(draft, "2");
    expect(reviewSupplies([chosen], false)[0]).toMatchObject({ isShort: true, lotLabel: "A", actualQtyMilli: 2000 });
  });
});

describe("supplies added while recording work", () => {
  const saved: CompletionSupply = {
    partId: "seal", partName: "Seal", spec: null, unit: "pcs", trackingMode: "discrete",
    suggestedQtyMilli: 2000, availableMilli: 4000, lotLabel: "A",
  };
  it("starts with the equipment amount but does not claim it was planned", () => {
    const draft = addedSupplyDraft(saved);
    expect(draft.quantity).toBe("2");
    const result = submittedSupply(reviewSupplies([draft], false)[0]!);
    expect(result).toEqual({
      partId: "seal", expectedUnit: "pcs", expectedTrackingMode: "discrete",
      expectedQtyMilli: null, actualQtyMilli: 2000,
    });
    expect(addedSupplyDraft({ ...saved, suggestedQtyMilli: null }).quantity).toBe("1");
    for (const quantity of ["", "0", "0.5", "1000001"]) {
      expect(reviewSupplies([changeQuantity(draft, quantity)], false)[0]?.invalid).toBe(true);
    }
  });

  it("requires a measured amount without a suggestion and keeps thousandths", () => {
    const measured = { ...saved, unit: "l", trackingMode: "measured", suggestedQtyMilli: null } as const;
    const draft = addedSupplyDraft(measured);
    expect(draft.quantity).toBe("");
    const empty = reviewSupplies([draft], false)[0]!;
    expect(empty.invalid).toBe(true);
    expect(() => submittedSupply(empty)).toThrow("valid quantity");
    const typed = changeQuantity(draft, "0.125");
    expect(submittedSupply(reviewSupplies([typed], false)[0]!)).toMatchObject({
      expectedUnit: "l", expectedTrackingMode: "measured", expectedQtyMilli: null, actualQtyMilli: 125,
    });
    expect(addedSupplyDraft({ ...measured, suggestedQtyMilli: 250 }).quantity).toBe("0.25");
  });

  it("waits for the dated balance and clears the decision when quantity or day changes", () => {
    const draft: SupplyDraft = {
      item: { ...saved, availableMilli: 1000 }, quantity: "2", resolutionIfShort: "adjust_up",
    };
    const earlier = reviewSupplies([draft], true)[0]!;
    expect(earlier).toMatchObject({ balanceKnown: false, isShort: false, lotLabel: null });
    expect(submittedSupply(earlier)).not.toHaveProperty("resolutionIfShort");
    const confirmed: SupplyDraft = { ...draft, confirmed: { availableMilli: 500, lotLabel: "B" } };
    const checked = reviewSupplies([confirmed], true)[0]!;
    expect(checked).toMatchObject({ balanceKnown: true, confirmedShort: true, lotLabel: "B", availableMilli: 500 });
    expect(submittedSupply(checked).resolutionIfShort).toBe("adjust_up");
    for (const quantity of ["2", "3"]) {
      const edited = changeQuantity(confirmed, quantity);
      const recheck = reviewSupplies([edited], true)[0]!;
      expect(recheck).toMatchObject({ balanceKnown: false, confirmedShort: false, lotLabel: null });
      expect(submittedSupply(recheck)).not.toHaveProperty("resolutionIfShort");
    }
    const differentBatch = reviewSupplies([changeQuantity(confirmed, "3")], false)[0]!;
    expect(differentBatch).toMatchObject({ balanceKnown: false, lotLabel: null, isShort: false });
    expect(submittedSupply(differentBatch)).not.toHaveProperty("resolutionIfShort");
  });
});

describe("diffMaterials", () => {
  it("allows zero used even when a previous discrepancy left a negative balance", () => {
    const rows = diffMaterials([line({ partId: "filter", availableMilli: -1000 })],
      [{ partId: "filter", actualQtyMilli: 0 }]);
    expect(shortLines(rows)).toEqual([]);
    expect(resolutionsComplete(rows)).toBe(true);
  });

  it("reports the delta against what was expected", () => {
    const lines = [line({ partId: "filter", expectedQtyMilli: 2000 })];
    const rows = diffMaterials(lines, [{ partId: "filter", actualQtyMilli: 3000 }]);
    expect(rows[0]).toMatchObject({
      expectedQtyMilli: 2000,
      actualQtyMilli: 3000,
      deltaMilli: 1000,
      isShort: false,
      shortfallMilli: 0,
    });
  });

  it("records zero used as a real answer, not as a missing value", () => {
    const lines = [line({ partId: "filter", expectedQtyMilli: 2000 })];
    const rows = diffMaterials(lines, [{ partId: "filter", actualQtyMilli: 0 }]);
    expect(rows[0]).toMatchObject({ actualQtyMilli: 0, deltaMilli: -2000, isShort: false });
  });

  it("computes the shortfall against the ledger, not against the expectation", () => {
    const lines = [line({ partId: "filter", expectedQtyMilli: 2000, availableMilli: 1000 })];
    const rows = diffMaterials(lines, [{ partId: "filter", actualQtyMilli: 2000 }]);
    expect(rows[0]).toMatchObject({ availableMilli: 1000, shortfallMilli: 1000, isShort: true });
  });

  it("does not call a line short when less was used than the shelf holds", () => {
    const lines = [line({ partId: "filter", expectedQtyMilli: 4000, availableMilli: 1000 })];
    const rows = diffMaterials(lines, [{ partId: "filter", actualQtyMilli: 1000 }]);
    expect(rows[0]?.isShort).toBe(false);
  });

  it("keeps a part the user added that nothing expected", () => {
    const rows = diffMaterials([], [{ partId: "surprise", actualQtyMilli: 1000 }]);
    expect(rows[0]).toMatchObject({
      partId: "surprise",
      expectedQtyMilli: 0,
      availableMilli: 0,
      shortfallMilli: 1000,
      isShort: true,
    });
  });

  it("only exposes a resolution on a line that is actually short", () => {
    const lines = [line({ partId: "filter", availableMilli: 5000 })];
    const rows = diffMaterials(lines, [
      { partId: "filter", actualQtyMilli: 2000, resolutionIfShort: "adjust_up" },
    ]);
    expect(rows[0]?.resolutionIfShort).toBeNull();
  });
});

describe("shortLines and resolutionsComplete", () => {
  const lines = [
    line({ partId: "filter", expectedQtyMilli: 2000, availableMilli: 1000 }),
    line({ partId: "seal", expectedQtyMilli: 1000, availableMilli: 4000 }),
  ];

  it("a form with enough stock everywhere is submittable untouched", () => {
    const rows = diffMaterials(
      [line({ partId: "seal", expectedQtyMilli: 1000, availableMilli: 4000 })],
      [{ partId: "seal", actualQtyMilli: 1000 }],
    );
    expect(shortLines(rows)).toHaveLength(0);
    expect(resolutionsComplete(rows)).toBe(true);
  });

  it("a short line without a choice blocks; with a choice it does not", () => {
    const without = diffMaterials(lines, [
      { partId: "filter", actualQtyMilli: 2000 },
      { partId: "seal", actualQtyMilli: 1000 },
    ]);
    expect(shortLines(without).map((row) => row.partId)).toEqual(["filter"]);
    expect(resolutionsComplete(without)).toBe(false);

    const withChoice = diffMaterials(lines, [
      { partId: "filter", actualQtyMilli: 2000, resolutionIfShort: "consume_available" },
      { partId: "seal", actualQtyMilli: 1000 },
    ]);
    expect(resolutionsComplete(withChoice)).toBe(true);
  });
});

describe("missingRequired", () => {
  it("flags a required line that was zeroed out, and ignores an optional one", () => {
    const lines = [
      line({ partId: "filter", isRequired: true }),
      line({ partId: "extra", isRequired: false }),
    ];
    const missing = missingRequired(lines, [
      { partId: "filter", actualQtyMilli: 0 },
      { partId: "extra", actualQtyMilli: 0 },
    ]);
    expect(missing.map((row) => row.partId)).toEqual(["filter"]);
  });
});

describe("quantity formatting", () => {
  it("renders thousandths as whole units", () => {
    expect(formatQty(2000, "pcs")).toBe("2 pcs");
    expect(formatQty(0, "pcs")).toBe("0 pcs");
    expect(formatQty(1500, "l")).toBe("1.5 l");
    expect(formatQty(1250, "kg")).toBe("1.25 kg");
  });

  it("parses back into thousandths, and refuses anything that is not a quantity", () => {
    expect(parseQty("2")).toBe(2000);
    expect(parseQty("1.5")).toBe(1500);
    expect(parseQty("1,5")).toBe(1500);
    expect(parseQty("0")).toBe(0);
    expect(parseQty("")).toBeNull();
    expect(parseQty("-1")).toBeNull();
    expect(parseQty("two")).toBeNull();
    // Four decimals would be sub-thousandth precision the schema cannot hold.
    expect(parseQty("1.2345")).toBeNull();
  });

  it("steps by whole units for a discrete part", () => {
    expect(qtyStep("discrete")).toBe(1);
    expect(qtyStep("measured")).toBe(0.001);
  });
});

describe("provenance wording", () => {
  it("explains why a line is pre-filled", () => {
    expect(describeSource("plan")).toBe("From this plan");
    expect(describeSource("asset_consumable")).toBe("What this unit consumes");
    expect(describeSource("condition_rule")).toBe("Default part for this alert");
  });

  it("states the balance without claiming it is enough", () => {
    expect(describeStock(line({ partId: "a", expectedQtyMilli: 2000, availableMilli: 1000 }))).toEqual({
      text: "1 pcs in stock",
      sufficient: false,
    });
  });
});
