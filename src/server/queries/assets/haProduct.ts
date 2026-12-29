import "server-only";
import { inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, type AssetCategory } from "@/db/schema";
import { productIdentifier, productKey } from "@/domain/productKey";

export interface ReportedProduct {
  manufacturer?: string;
  modelName?: string;
  modelCode?: string;
  serialNumber?: string;
}

type Row = {
  id: string;
  deviceId: string;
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
function deviceRows(db: Db, ids: string[] | undefined, includeSerial: boolean) {
  return db.all<Row>(sql`SELECT a.id, d.device_id deviceId, a.manufacturer savedMake, a.model_name savedModel,
    a.product_code savedCode, d.manufacturer make, d.model, d.model_code code,
    ${includeSerial ? sql`a.serial_number savedSerial, d.serial_number serial` : sql`NULL savedSerial, NULL serial`}
    FROM asset a JOIN asset_ha_link l ON l.asset_id=a.id JOIN ha_device d ON d.device_id=l.ha_device_id
    WHERE ${ids === undefined ? sql`1` : inArray(sql`a.id`, ids)}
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
}

function same(left: string | null, right?: string) {
  return !!left && !!right && left.trim().toLowerCase() === right.toLowerCase();
}

function modelDetails(row: Row) {
  const make = label(row.make), model = label(row.model), code = label(row.code);
  if (row.savedMake && make && !same(row.savedMake, make)) return null;
  if (row.savedModel && model && !same(row.savedModel, model) && !same(row.savedModel, code)) return null;
  return { make, model, code };
}

/** A batch of directory records needs product labels only. The card and exact serial search use the other forms. */
export function reportedProducts(db: Db, scope?: string | string[]): Map<string, ReportedProduct> {
  const result = new Map<string, ReportedProduct>();
  const ids = typeof scope === "string" ? [scope] : scope;
  for (const row of deviceRows(db, ids, !Array.isArray(scope))) {
    const details = modelDetails(row);
    if (!details) continue;
    const { make, model, code } = details;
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

export interface EquipmentModel {
  manufacturer: string | null;
  modelName: string | null;
  modelCode: string | null;
  productCode: string | null;
  category: AssetCategory;
  key: string | null;
  /** Set only for a current, unambiguous linked device with compatible product details. */
  haDeviceId: string | null;
}

/** Keep both variant codes searchable even when two products share a marketing name. */
export function equipmentProductLabel(model: EquipmentModel | undefined) {
  if (!model) return "";
  return [...new Set([model.manufacturer, model.modelName, model.modelCode, model.productCode])]
    .filter(Boolean).join(" ");
}

/** Match manuals only on a complete, current product. Identical marketing names
 * can hide different variants. Keep the HA model code even if the editor hides a
 * duplicate display value. A household product code is not HA model evidence. */
export function equipmentModels(db: Db, ids?: string[]): Map<string, EquipmentModel> {
  const units = db.select({
    id: asset.id, make: asset.manufacturer, model: asset.modelName, status: asset.status,
    productCode: asset.productCode, category: asset.category,
    replacedBy: asset.replacedByAssetId, virtual: asset.isVirtual,
  }).from(asset).where(ids && inArray(asset.id, ids)).all();
  const devices = new Map(deviceRows(db, ids, false).map(row => [row.id, row]));
  const result = new Map<string, EquipmentModel>();
  for (const unit of units) {
    const row = devices.get(unit.id);
    const device = row && modelDetails(row);
    const manufacturer = unit.make || device?.make || null;
    const modelName = unit.model || device?.model || null;
    const modelCode = device?.code ?? null;
    const product = unit.status === "installed" && !unit.replacedBy && !unit.virtual && device !== null
      ? productKey(manufacturer, modelName) : null;
    const key = product && JSON.stringify([product, productIdentifier(modelCode)]);
    result.set(unit.id, {
      manufacturer, modelName, modelCode, productCode: unit.productCode, category: unit.category,
      key, haDeviceId: device && row ? row.deviceId : null,
    });
  }
  return result;
}
