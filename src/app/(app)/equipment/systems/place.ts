import type { SystemMember } from "@/server/queries/assets/systems";

export function equipmentPlace(item: Pick<SystemMember, "locationName" | "parentName" | "mappedKind">) {
  if (item.mappedKind === "floor") return `${item.locationName} (map level only)`;
  const place = [item.parentName, item.locationName].filter(Boolean).join(" · ");
  if (item.mappedKind === "room") return `${place} (room from House)`;
  return place || "No location";
}
