import "server-only";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { productIdentifier } from "@/domain/productKey";

export interface ReportedProduct {
  manufacturer?: string;
  modelName?: string;
  modelCode?: string;
  serialNumber?: string;
}

type Row = {
  id: string;
  savedMake: string | null;
  savedModel: string | null;
  savedCode: string | null;
  savedSerial: string | null;
  make: string | null;
  model: string | null;
  code: string | null;
  serial: string | null;
};

function label(text: string | null) {
  const value = text?.trim();
  return value && value.length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(value) &&
    productIdentifier(value) && !/^unavailable$/i.test(value) ? value : undefined;
}

/** A read-through, never a write to equipment. A reading alone cannot identify
 * a physical unit. A status device is normal for an import with a primary reading.
 * Exclude shared devices and ambiguous or conflicting primary identities.
 * Serial numbers stay server-side outside the one signed-in equipment card. */
export function reportedProducts(db: Db, assetId?: string): Map<string, ReportedProduct> {
  const result = new Map<string, ReportedProduct>();
  const rows = db.all<Row>(sql`SELECT a.id, a.manufacturer savedMake, a.model_name savedModel,
    a.product_code savedCode, a.serial_number savedSerial, d.manufacturer make, d.model, d.model_code code,
    d.serial_number serial
    FROM asset a JOIN asset_ha_link l ON l.asset_id=a.id JOIN ha_device d ON d.device_id=l.ha_device_id
    WHERE ${assetId === undefined ? sql`1` : sql`a.id=${assetId}`}
      AND a.status IN ('planned','installed') AND a.replaced_by_asset_id IS NULL AND a.is_virtual=0
      AND l.link_kind='device' AND l.role IN ('primary','status') AND l.link_state IN ('active','renamed')
      AND d.disabled_by IS NULL AND d.removed_at_ms IS NULL AND d.entry_type IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM asset_ha_link other WHERE other.link_kind='device'
          AND other.link_state IN ('active','renamed') AND other.id<>l.id
          AND (other.ha_device_id=d.device_id OR other.asset_id=a.id)
      )
      AND NOT EXISTS (
        SELECT 1 FROM asset_ha_link p LEFT JOIN ha_entity e ON e.registry_id=p.ha_entity_registry_id
        WHERE p.asset_id=a.id AND p.link_kind='entity' AND p.role='primary'
          AND p.link_state IN ('active','renamed','missing') AND e.device_id IS NOT d.device_id
      )`);
  for (const row of rows) {
    const make = label(row.make), model = label(row.model), code = label(row.code);
    const same = (left: string | null, right?: string) =>
      !!left && !!right && left.trim().toLowerCase() === right.toLowerCase();
    if (row.savedMake && make && !same(row.savedMake, make)) continue;
    if (row.savedModel && model && !same(row.savedModel, model) && !same(row.savedModel, code)) continue;
    const product: ReportedProduct = {};
    if (!row.savedMake && make) product.manufacturer = make;
    if (!row.savedModel && model) product.modelName = model;
    if (code && !same(row.savedCode, code) && !same(row.savedModel || row.model, code)) product.modelCode = code;
    const serial = label(row.serial);
    if (!row.savedSerial && serial) product.serialNumber = serial;
    if (Object.keys(product).length) result.set(row.id, product);
  }
  return result;
}
