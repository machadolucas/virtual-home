/**
 * Unit formatting for milli quantities.
 *
 * The invariant these tests protect: the number a person types and the number the ledger stores
 * round-trip, and a whole amount never grows a decimal tail. `2000` reading as `"2.000 pcs"` looks
 * like a precision claim nobody made.
 */
import { describe, expect, it } from "vitest";
import {
  MILLI,
  formatMilli,
  formatQuantity,
  formatSignedQuantity,
  isWholeUnit,
  parseQuantityToMilli,
  readLeadTimeDays,
  readOptionalQuantity,
  readRestockQuantity,
  readPrice,
  readRowQuantity,
  stockDisplay,
} from "@/features/inventory/units";

it("keeps new restocking quantities receivable without changing saved fractions", () => {
  expect(readRestockQuantity("1,5", "discrete").error).toMatch(/whole/);
  expect(readRestockQuantity("1.5", "discrete", "1.25", "positive").error).toMatch(/whole/);
  expect(readRestockQuantity("1,50", "discrete", "1.5")).toEqual({ qtyMilli: 1500, error: null });
  expect(readRestockQuantity("2", "discrete", "1.5")).toEqual({ qtyMilli: 2000, error: null });
  expect(readRestockQuantity("", "discrete", "1.5")).toEqual({ qtyMilli: null, error: null });
  expect(readRestockQuantity("0", "discrete", undefined, "positive").error).toMatch(/zero/);
  expect(readRestockQuantity("0", "discrete")).toEqual({ qtyMilli: 0, error: null });
  for (const mode of ["measured", "estimated"] as const) {
    expect(readRestockQuantity("0,005", mode, undefined, "positive")).toEqual({ qtyMilli: 5, error: null });
  }
});

describe("formatMilli", () => {
  it("prints a whole amount with no decimal tail", () => {
    expect(formatMilli(2000)).toBe("2");
    expect(formatMilli(1000)).toBe("1");
    expect(formatMilli(0)).toBe("0");
  });

  it("keeps the thousandths a fractional amount actually has", () => {
    expect(formatMilli(750)).toBe("0.75");
    expect(formatMilli(1500)).toBe("1.5");
    expect(formatMilli(1)).toBe("0.001");
  });

  it("prints negatives, because a negative balance is a real state", () => {
    expect(formatMilli(-2000)).toBe("-2");
    expect(formatMilli(-500)).toBe("-0.5");
  });

  it("shows all recorded digits for small measured amounts", () => {
    expect(formatQuantity(2500, "ml")).toBe("2.5 ml");
    expect(formatQuantity(1, "g")).toBe("0.001 g");
    expect(formatSignedQuantity(-1, "m")).toBe("−0.001 m");
  });
});

describe("formatQuantity", () => {
  it("appends the unit", () => {
    expect(formatQuantity(2000, "pcs")).toBe("2 pcs");
    expect(formatQuantity(750, "l")).toBe("0.75 l");
  });

  it("counts a kit in kits, singular and plural", () => {
    expect(formatQuantity(1000, "pcs", true)).toBe("1 kit");
    expect(formatQuantity(2000, "pcs", true)).toBe("2 kits");
    expect(formatQuantity(0, "pcs", true)).toBe("0 kits");
    // One kit short is still "1 kit", with the sign carried by the caller.
    expect(formatQuantity(-1000, "pcs", true)).toBe("-1 kit");
  });

  it("uses the kit wording even when the part's unit is not pcs", () => {
    expect(formatQuantity(2000, "l", true)).toBe("2 kits");
  });
});

describe("formatSignedQuantity", () => {
  it("uses a real minus sign, not a hyphen", () => {
    expect(formatSignedQuantity(-2000, "pcs")).toBe("−2 pcs");
    expect(formatSignedQuantity(2000, "pcs")).toBe("+2 pcs");
  });
});

describe("parseQuantityToMilli", () => {
  it("round-trips whole and fractional amounts", () => {
    expect(parseQuantityToMilli("2")).toBe(2000);
    expect(parseQuantityToMilli("0.75")).toBe(750);
    expect(parseQuantityToMilli("1.5")).toBe(1500);
  });

  it("accepts a comma, because a Finnish keyboard produces one", () => {
    expect(parseQuantityToMilli("0,75")).toBe(750);
    expect(parseQuantityToMilli("1,5")).toBe(1500);
  });

  it("accepts Finnish thousands groups with ordinary and nonbreaking spaces", () => {
    for (const separator of [" ", "\u00a0", "\u202f"]) {
      expect(parseQuantityToMilli(`1${separator}234${separator}567,5`)).toBe(1_234_567_500);
      expect(parseQuantityToMilli(`-1${separator}234.5`)).toBe(-1_234_500);
    }
  });

  it("rejects malformed or mixed grouping, unfinished decimals, and values outside the safe range", () => {
    for (const raw of ["1 00", "1  000", "1\t000", "1 234\u202f567", "1,234.50", "1.234,50", "12,", "12.", "9007199254740991"]) {
      expect(parseQuantityToMilli(raw)).toBeNull();
    }
  });

  it("returns null for an empty or unparseable field rather than guessing zero", () => {
    expect(parseQuantityToMilli("")).toBeNull();
    expect(parseQuantityToMilli("   ")).toBeNull();
    expect(parseQuantityToMilli("two")).toBeNull();
    expect(parseQuantityToMilli("1.2.3")).toBeNull();
    expect(parseQuantityToMilli("1e3")).toBeNull();
  });

  it("accepts extra trailing zeros and refuses quantities that would change on save", () => {
    expect(parseQuantityToMilli("0.3333")).toBeNull();
    expect(parseQuantityToMilli("1.00001")).toBeNull();
    expect(parseQuantityToMilli("0,33300")).toBe(333);
    expect(parseQuantityToMilli("-.001")).toBe(-1);
  });

  it("keeps every digit at the storage limit", () => {
    for (const milli of [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1]) {
      expect(parseQuantityToMilli(formatMilli(milli))).toBe(milli);
    }
    expect(parseQuantityToMilli("9007199254740.992")).toBeNull();
  });

  it("survives the round trip for every fraction a unit can show", () => {
    for (const raw of ["0", "0.5", "0.001", "12.345", "-3.25"]) {
      const milli = parseQuantityToMilli(raw);
      expect(milli).not.toBeNull();
      expect(parseQuantityToMilli(formatMilli(milli as number))).toBe(milli);
    }
  });
});

describe("isWholeUnit", () => {
  it("is the discrete-part invariant", () => {
    expect(isWholeUnit(2000)).toBe(true);
    expect(isWholeUnit(0)).toBe(true);
    expect(isWholeUnit(-1000)).toBe(true);
    expect(isWholeUnit(1500)).toBe(false);
    expect(isWholeUnit(1)).toBe(false);
  });

  it("agrees with the ledger's own multiple-of-1000 rule", () => {
    expect(MILLI).toBe(1000);
  });
});

describe("stockDisplay", () => {
  it("calls a negative balance negative rather than clamping it to zero", () => {
    const display = stockDisplay(-1000, "pcs", false, 2000);
    expect(display.tone).toBe("negative");
    expect(display.label).toBe("-1 pcs");
  });

  it("distinguishes empty from low", () => {
    expect(stockDisplay(0, "pcs", false, 2000).tone).toBe("empty");
    expect(stockDisplay(1000, "pcs", false, 2000).tone).toBe("low");
    expect(stockDisplay(2000, "pcs", false, 2000).tone).toBe("ok");
  });

  it("is never low when no threshold is set", () => {
    expect(stockDisplay(1000, "pcs", false, null).tone).toBe("ok");
  });
});

describe("readPrice", () => {
  it("reads the separators a Finnish keyboard produces", () => {
    expect(readPrice("12,90")).toEqual({ cents: 1290, error: null });
    expect(readPrice("12.90")).toEqual({ cents: 1290, error: null });
    // The three hand-rolled parsers this replaced did `replace(",", ".")` + `parseFloat`, which
    // read these two as 1,00 € and 1,23 € respectively.
    expect(readPrice("1 234,50")).toEqual({ cents: 123450, error: null });
    expect(readPrice("1,234.50")).toEqual({ cents: 123450, error: null });
    expect(readPrice("12,90 €")).toEqual({ cents: 1290, error: null });
  });

  it("distinguishes an empty box from an unreadable one", () => {
    expect(readPrice("")).toEqual({ cents: null, error: null });
    expect(readPrice("   ")).toEqual({ cents: null, error: null });
    expect(readPrice("abc").cents).toBeNull();
    expect(readPrice("abc").error).not.toBeNull();
    expect(readPrice("12,9000")).toEqual({ cents: null, error: expect.any(String) });
  });

  it("refuses a negative price rather than storing one", () => {
    expect(readPrice("-5,00").cents).toBeNull();
    expect(readPrice("-5,00").error).not.toBeNull();
  });
});

describe("readRowQuantity", () => {
  it("accepts an amount and reports everything else", () => {
    expect(readRowQuantity("2")).toEqual({ qtyMilli: 2000, error: null });
    expect(readRowQuantity("0,75")).toEqual({ qtyMilli: 750, error: null });
  });

  it("never returns a usable amount for a row that would be dropped", () => {
    // These are the three shapes that used to be silently filtered out of a whole-list save,
    // deleting the row and reporting success.
    for (const raw of ["", "abc", "0", "-1"]) {
      const reading = readRowQuantity(raw);
      expect(reading.qtyMilli).toBeNull();
      expect(reading.error).not.toBeNull();
    }
  });
});

describe("readOptionalQuantity", () => {
  it("distinguishes an explicit clear from invalid text or out-of-range amounts", () => {
    expect(readOptionalQuantity("")).toEqual({ qtyMilli: null, error: null });
    expect(readOptionalQuantity("0")).toEqual({ qtyMilli: 0, error: null });
    expect(readOptionalQuantity("1\u202f000,25")).toEqual({ qtyMilli: 1_000_250, error: null });
    for (const invalid of [" ", "12,", "1 2", "-1"]) {
      expect(readOptionalQuantity(invalid)).toMatchObject({ qtyMilli: null, error: expect.any(String) });
    }
    expect(readOptionalQuantity("0", "positive")).toMatchObject({ qtyMilli: null, error: expect.any(String) });
    expect(readOptionalQuantity("", "positive")).toEqual({ qtyMilli: null, error: null });
  });
});

describe("readLeadTimeDays", () => {
  it("accepts a clear, same-day delivery and the full supported range", () => {
    expect(readLeadTimeDays("")).toEqual({ days: null, error: null });
    expect(readLeadTimeDays("0")).toEqual({ days: 0, error: null });
    expect(readLeadTimeDays(" 3650 ")).toEqual({ days: 3650, error: null });
  });
  it("keeps an invalid entry visible instead of sending its integer prefix", () => {
    for (const raw of ["3,5", "2.9", "2 days", "-1", "3651", "   "]) {
      expect(readLeadTimeDays(raw)).toMatchObject({ days: null, error: expect.any(String) });
    }
  });
});
