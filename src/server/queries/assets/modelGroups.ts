import "server-only";
import { createHash } from "node:crypto";
import type { Db } from "@/db/client";
import { productIdentifier } from "@/domain/productKey";
import { equipmentModels } from "./haProduct";

export interface ModelGroup {
  value: string;
  label: string;
  hint: string;
  assetIds: string[];
}

/** Match the supply picker. The HA model code in model.key and the saved
 * product code are independent evidence. A display label never determines membership. */
export function readModelGroups(db: Db, models = equipmentModels(db)): ModelGroup[] {
  const groups = new Map<string, Omit<ModelGroup, "value">>();
  const coded = new Set<string>();
  // Use the same representative spelling and member order regardless of SQL row order.
  for (const id of [...models.keys()].sort()) {
    const model = models.get(id);
    if (!model?.key || model.category === "software") continue;
    const make = model.manufacturer?.trim(), name = model.modelName?.trim();
    if (!make || !name || /^unavailable$/i.test(make) || /^unavailable$/i.test(name)) continue;
    const productCode = productIdentifier(model.productCode);
    const key = JSON.stringify([model.key, productCode]);
    const group = groups.get(key);
    if (group) {
      group.assetIds.push(id);
      continue;
    }
    const label = `${make} ${name}`;
    const hint = [
      model.modelCode && `Model code ${model.modelCode}`,
      productCode && `Product code ${model.productCode?.trim()}`,
    ].filter(Boolean).join(" · ");
    if (hint) coded.add(label.toLowerCase());
    groups.set(key, { label, hint, assetIds: [id] });
  }
  const result: ModelGroup[] = [];
  for (const [key, group] of groups) {
    if (group.assetIds.length < 2) continue;
    const value = createHash("sha256").update(key).digest("hex");
    const hint = group.hint || (coded.has(group.label.toLowerCase()) ? "No variant code" : "");
    result.push({ ...group, value, hint });
  }
  return result.sort((a, b) => a.label.localeCompare(b.label) || a.hint.localeCompare(b.hint) ||
    a.value.localeCompare(b.value));
}
