import "server-only";
import { createHash } from "node:crypto";
import { asset, location } from "@/db/schema";
import type { EquipmentHouseMarker } from "../equipmentHouse";
import { equipmentPlaceFields } from "./equipmentChoices";
import type { ReportedProduct } from "./haProduct";

export const categoryReviewFields = {
  id: asset.id, name: asset.name, category: asset.category, updatedAtMs: asset.updatedAtMs,
  manufacturer: asset.manufacturer, modelName: asset.modelName, productCode: asset.productCode,
  locationId: location.id, ...equipmentPlaceFields,
};

type ReviewRow = Pick<typeof asset.$inferSelect, "id" | "name" | "manufacturer" | "modelName" | "productCode"> & {
  locationId: string | null;
  assignedLocationId: string | null;
  locationName: string | null;
  locationKind: string | null;
  parentName: string | null;
};

/** The list and the save use the same displayed values. A marker can move behind
 * an assigned room. HA can update a product label without touching the unit. */
export function categoryReviewDetails(row: ReviewRow, reported?: ReportedProduct, marker?: EquipmentHouseMarker) {
  const manufacturer = row.manufacturer || reported?.manufacturer || null;
  const modelName = row.modelName || reported?.modelName || null;
  const modelCode = reported?.modelCode;
  const mappedKind: "room" | "floor" | null = row.assignedLocationId === null && (row.locationKind === "room" || row.locationKind === "floor")
    ? row.locationKind : null;
  const locationPath = row.locationName === null ? null : row.parentName === null || mappedKind === "floor"
    ? row.locationName : `${row.parentName} · ${row.locationName}`;
  const houseSymbol = marker?.symbol ?? null;
  // Keep the request small. Only identity and room matter for a marker, never coordinates or sync times.
  const categoryReviewHash = createHash("sha256").update(JSON.stringify([
    row.id, row.name, manufacturer, modelName, modelCode, row.productCode,
    row.locationId, locationPath, mappedKind, houseSymbol, marker?.id, marker?.modelId, marker?.kind, marker?.node,
  ])).digest("hex");
  return { manufacturer, modelName, modelCode, productCode: row.productCode, mappedKind, locationPath, houseSymbol, categoryReviewHash };
}
