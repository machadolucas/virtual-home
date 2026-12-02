"use server";

import { redirect, RedirectType } from "next/navigation";
import { bindOperation } from "@/server/operations/web";
import * as operations from "@/server/operations/assets/equipment";

export const createEquipment = bindOperation(operations.createEquipment, false);
export const createEquipmentDraft = bindOperation(operations.createEquipmentDraft, false);
export const createEquipmentFromFile = bindOperation(operations.createEquipmentFromFile, false);
export const saveNameplateIdentifiers = bindOperation(operations.saveNameplateIdentifiers, false);
export const updateEquipment = bindOperation(operations.updateEquipment, false);
export const setConsumables = bindOperation(operations.setConsumables, false);
export const retireEquipment = bindOperation(operations.retireEquipment, false);
export const replaceEquipment = bindOperation(operations.replaceEquipment, false);

export async function replaceEquipmentAndOpen(input: unknown) {
  const result = await replaceEquipment(input);
  if (!result.ok) return result;

  // Let Next apply the invalidation and navigate together. A subsequent client push can lose to a
  // refresh of the old intercepted record and its retained background.
  redirect(`/equipment/${result.data.newAssetId}`, RedirectType.push);
}
