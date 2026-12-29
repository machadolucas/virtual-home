import { describe, expect, it } from "vitest";
import { displayDetail, equipmentDetails, reviewEquipmentDetails, savedDetail } from "@/features/assets/editedDetails";

const input = { productCode: "AX-2", parentAssetId: "pump", purchasePrice: "12,30",
  currency: "EUR", warrantyUntil: "2027-10-12", expectedLifeYears: "0" };
const saved = equipmentDetails(input);

describe("equipment details in a parked form", () => {
  it("omits unchanged fields and keeps price and currency together", () => {
    const draft = equipmentDetails({ ...input, productCode: " AX-2 ", purchasePrice: "12.30", currency: "eur" });
    const current = { ...saved, parentAssetId: null, currency: "USD" };
    expect(reviewEquipmentDetails(saved, draft, current)).toEqual({ changes: {}, conflicts: [] });
    expect(reviewEquipmentDetails(saved, { ...draft, purchasePriceCents: 0 }, current)).toEqual({
      changes: { purchasePriceCents: 0, currency: "EUR" }, conflicts: ["purchasePriceCents"],
    });
    expect(displayDetail("purchasePriceCents", current)).toEqual({ purchasePrice: "12.30", currency: "USD" });
  });

  it("keeps explicit clears and only rebases the resolved difference", () => {
    const current = { ...saved, productCode: "AX-3", expectedLifeYears: 5, parentAssetId: "fan" };
    const draft = equipmentDetails({ ...input, productCode: "", expectedLifeYears: "", warrantyUntil: "" });
    expect(reviewEquipmentDetails(saved, draft, current)).toEqual({
      changes: { productCode: null, expectedLifeYears: null, warrantyUntil: null },
      conflicts: ["productCode", "expectedLifeYears"],
    });
    const rebased = { ...saved, ...savedDetail("productCode", current) };
    expect(reviewEquipmentDetails(rebased, draft, current).conflicts).toEqual(["expectedLifeYears"]);
    expect(displayDetail("expectedLifeYears", saved)).toEqual({ expectedLifeYears: "0" });
    expect(reviewEquipmentDetails(saved, { ...saved, productCode: current.productCode }, current).conflicts).toEqual([]);
  });
});
