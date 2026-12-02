import type { HaLinkRole } from "@/db/schema/assets";

export function defaultEquipmentEntityRole(entity: {
  domain: string; deviceClass: string | null; unitOfMeasurement: string | null; canonicalBattery: boolean; belongsToDevice: boolean;
}, links: readonly { role: HaLinkRole; linkKind: "device" | "entity" }[]): HaLinkRole {
  if (entity.canonicalBattery && entity.domain === "sensor" && entity.deviceClass === "battery" &&
      entity.unitOfMeasurement === "%" && !links.some(link => link.role === "battery_level")) return "battery_level";
  if (entity.belongsToDevice && !links.some(link => link.role === "primary") &&
      (entity.domain === "light" || (entity.domain === "binary_sensor" && ["occupancy", "motion"].includes(entity.deviceClass ?? "")))) return "primary";
  return "status";
}
