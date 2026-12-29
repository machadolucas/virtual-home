import type { SystemKind } from "@/db/schema";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";
import { matchesSymbol, systemSymbolGroups } from "./houseSymbols";
import { SYSTEM_KIND_LABEL } from "./labels";
import { routeSetupConflict, routeSetupTarget } from "./routeSetup";
import { systemNameKey } from "./systemName";

export const HOUSE_SETUP_ROUTE_LIMIT = 200;
export const HOUSE_SETUP_KEYS = [
  "lights", "sensors", "controls", "network", "heat", "ventilation", "water", "wastewater", "electrical",
] as const;
type GroupKey = typeof HOUSE_SETUP_KEYS[number];
type Target = { name: string; kind: SystemKind };

// Keys identify reviewed groups. A system kind alone cannot distinguish
// lighting from electrical runs, or sensors from switches and remotes.
const targets: Record<GroupKey, Target> = {
  lights: { name: "Lighting", kind: "electrical" },
  sensors: { name: "Sensors", kind: "other" },
  controls: { name: "Switches and remotes", kind: "other" },
  network: { name: SYSTEM_KIND_LABEL.networking, kind: "networking" },
  heat: { name: SYSTEM_KIND_LABEL.heating, kind: "heating" },
  ventilation: { name: SYSTEM_KIND_LABEL.ventilation, kind: "ventilation" },
  water: { name: SYSTEM_KIND_LABEL.water, kind: "water" },
  wastewater: { name: SYSTEM_KIND_LABEL.wastewater, kind: "wastewater" },
  electrical: { name: SYSTEM_KIND_LABEL.electrical, kind: "electrical" },
};

function equipmentOnly(key: GroupKey) {
  return key === "lights" || key === "sensors" || key === "controls";
}

export function houseSetupConflict(key: GroupKey, active: readonly Target[]) {
  const target = targets[key];
  if (!equipmentOnly(key)) return routeSetupConflict(target, active);
  return active.some(row => systemNameKey(row.name) === systemNameKey(target.name));
}

export interface HouseSetupGroup extends Target {
  key: GroupKey;
  equipment: HouseGroupCandidate[];
  routes: SystemRoute[];
}

/** Rebuild the same groups from a complete preview or only the reviewed subset
 * under the write lock. Never infer a connection from a name or from proximity. */
export function houseSetupGroups(
  candidates: readonly HouseGroupCandidate[],
  routes: readonly SystemRoute[],
  systems: readonly Pick<SystemRow, "status" | "kind" | "name">[],
): HouseSetupGroup[] {
  const active = systems.filter(row => row.status === "active");
  const bySymbol = Map.groupBy(candidates, row =>
    systemSymbolGroups.find(group => matchesSymbol(group.value, row.houseSymbol))?.value);
  const byKind = Map.groupBy(routes.filter(row => row.available && row.systemId === null &&
    (row.lifecycle === "installed" || row.lifecycle === "planned")), row => routeSetupTarget(row.medium)?.kind);
  const groups: HouseSetupGroup[] = [];
  for (const key of HOUSE_SETUP_KEYS) {
    const target = targets[key];
    const equipment = bySymbol.get(key) ?? [];
    const runs = equipmentOnly(key) ? [] : byKind.get(target.kind) ?? [];
    if ((!equipment.length && !runs.length) || houseSetupConflict(key, active)) continue;
    groups.push({ key, ...target, equipment, routes: runs });
  }
  return groups.sort((a, b) => (b.equipment.length + b.routes.length) - (a.equipment.length + a.routes.length));
}
