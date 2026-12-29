import { z } from "zod";
import { readPrice } from "@/features/inventory/units";

export const savedEquipmentDetails = z.object({
  productCode: z.string().nullable(),
  parentAssetId: z.string().nullable(),
  purchasePriceCents: z.number().int().nullable(),
  currency: z.string(),
  warrantyUntil: z.string().nullable(),
  expectedLifeYears: z.number().int().nullable(),
});

export type EquipmentDetails = z.infer<typeof savedEquipmentDetails>;
export const detailLabels = {
  productCode: "Product code", parentAssetId: "Part of", purchasePriceCents: "Purchase price",
  warrantyUntil: "Warranty until", expectedLifeYears: "Expected life",
};
export type DetailField = keyof typeof detailLabels;
export type DetailInput = Record<Exclude<keyof EquipmentDetails, "purchasePriceCents"> | "purchasePrice", string>;

export function equipmentDetails(form: DetailInput): EquipmentDetails {
  return {
    productCode: form.productCode.trim() || null,
    parentAssetId: form.parentAssetId || null,
    purchasePriceCents: readPrice(form.purchasePrice).cents,
    currency: form.currency.trim().toUpperCase() || "EUR",
    warrantyUntil: form.warrantyUntil || null,
    expectedLifeYears: form.expectedLifeYears.trim() ? Number(form.expectedLifeYears) : null,
  };
}

// A price in one currency must never inherit someone else's change to the currency alone.
function same(field: DetailField, a: EquipmentDetails, b: EquipmentDetails) {
  return a[field] === b[field] && (field !== "purchasePriceCents" || a.currency === b.currency);
}

export function savedDetail(field: DetailField, details: EquipmentDetails) {
  if (field === "purchasePriceCents") return { purchasePriceCents: details.purchasePriceCents, currency: details.currency };
  return { [field]: details[field] };
}

export function displayDetail(field: DetailField, details: EquipmentDetails): Partial<DetailInput> {
  if (field === "purchasePriceCents") return {
    purchasePrice: details.purchasePriceCents === null ? "" : (details.purchasePriceCents / 100).toFixed(2),
    currency: details.currency,
  };
  return { [field]: String(details[field] ?? "") };
}

export function reviewEquipmentDetails(
  expected: EquipmentDetails, draft: EquipmentDetails, current: EquipmentDetails | null,
) {
  const changes: Partial<EquipmentDetails> = {};
  const conflicts: DetailField[] = [];
  for (const field of Object.keys(detailLabels) as DetailField[]) {
    if (same(field, draft, expected)) continue;
    Object.assign(changes, savedDetail(field, draft));
    if (current && !same(field, current, expected) && !same(field, current, draft)) conflicts.push(field);
  }
  return { changes, conflicts };
}
