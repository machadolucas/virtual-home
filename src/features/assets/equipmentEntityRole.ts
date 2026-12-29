import type { HaLinkRole } from "@/db/schema/assets";

type ReadingType = {
  domain: string | null;
  deviceClass: string | null;
  unitOfMeasurement: string | null;
  batteryConflict?: boolean;
};

/** A battery can be temporarily unavailable. Its class and unit still have to
 * identify a percentage, with no contradictory evidence from its current state. */
export function isBatteryPercentage(entity: ReadingType) {
  return entity.domain === "sensor" && entity.deviceClass === "battery" && entity.unitOfMeasurement === "%" &&
    !entity.batteryConflict;
}

export function defaultEquipmentEntityRole(entity: ReadingType & {
  canonicalBattery: boolean; belongsToDevice: boolean;
}, links: readonly { role: HaLinkRole; linkKind: "device" | "entity" }[]): HaLinkRole {
  if (entity.canonicalBattery && isBatteryPercentage(entity) &&
      !links.some(link => link.role === "battery_level")) return "battery_level";
  if (entity.belongsToDevice && !links.some(link => link.role === "primary") &&
      (entity.domain === "light" || (entity.domain === "binary_sensor" && ["occupancy", "motion"].includes(entity.deviceClass ?? "")))) return "primary";
  return "status";
}
