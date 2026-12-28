import type { SystemMember } from "@/server/queries/assets/systems";

export function equipmentPlace(item: Pick<SystemMember, "locationName" | "mappedKind">) {
  if (item.mappedKind === "floor") return `${item.locationName} (map level only)`;
  if (item.mappedKind === "room") return `${item.locationName} (room from House)`;
  return item.locationName ?? "No location";
}
