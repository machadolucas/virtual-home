import "server-only";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset } from "@/db/schema";
import { productIdentifier, productKey } from "@/domain/productKey";

export interface SavedProduct {
  manufacturer: string;
  modelName: string;
  productCode: string;
  examples: string[];
}

/** Reuse only the identifiers saved on equipment. A reported HA model code
 * cannot stand in for the product code on a new unit. */
export function savedProducts(db: Db): SavedProduct[] {
  const rows = db.select({
    name: asset.name, manufacturer: asset.manufacturer, modelName: asset.modelName, productCode: asset.productCode,
  }).from(asset).where(and(
    inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId),
    eq(asset.isVirtual, false), ne(asset.category, "software"),
  )).orderBy(asc(asset.name), asc(asset.id)).all();

  const products = new Map<string, SavedProduct>();
  for (const row of rows) {
    const manufacturer = row.manufacturer?.trim() ?? "";
    const modelName = row.modelName?.trim() ?? "";
    const productCode = row.productCode?.trim() ?? "";
    const model = productKey(manufacturer, modelName);
    const code = productIdentifier(productCode);
    if (!model || (productCode && !code)) continue;
    if ([manufacturer, modelName, productCode].some(value =>
      value.length > 500 || /^unavailable$/i.test(value) || /[\p{Cc}\p{Cf}]/u.test(value))) continue;

    const key = JSON.stringify([model, code]);
    const product = products.get(key);
    if (product) product.examples.push(row.name);
    else products.set(key, { manufacturer, modelName, productCode, examples: [row.name] });
  }
  return [...products.values()].sort((a, b) => a.manufacturer.localeCompare(b.manufacturer) ||
    a.modelName.localeCompare(b.modelName) || a.productCode.localeCompare(b.productCode));
}
