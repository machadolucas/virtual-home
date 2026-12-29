import type { RegistryEntityRow } from "@/server/queries/ha/registry";
import type { BrowserEntity } from "../settings/home-assistant/RegistryBrowser";

/** Project only the fields used by the importer. Missing readings stay explicit,
 * while most entities have no visibility flags or existing equipment links. */
export function browserEntity(entity: RegistryEntityRow, ignored: boolean): BrowserEntity {
  return {
    registryId: entity.registryId,
    entityId: entity.entityId,
    domain: entity.domain,
    name: entity.name ?? entity.originalName,
    deviceClass: entity.deviceClass,
    unitOfMeasurement: entity.unitOfMeasurement,
    entityCategory: entity.entityCategory,
    state: entity.state,
    liveness: entity.liveness,
    ...(entity.batteryConflict && { batteryConflict: true }),
    ...(ignored && { ignored }),
    ...(entity.disabledBy !== null && { disabledBy: entity.disabledBy }),
    ...(entity.hiddenBy !== null && { hiddenBy: entity.hiddenBy }),
    ...(entity.linkedAssetName !== null && { linkedAssetName: entity.linkedAssetName }),
    ...(entity.linkedAssetIds.length > 0 && { linkedAssetIds: entity.linkedAssetIds }),
  };
}
