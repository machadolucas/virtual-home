import type { InfraMedium, SystemKind } from "@/db/schema";
import { systemOfMedium } from "@/features/projects/infraMedium";
import { SYSTEM_KIND_LABEL } from "./labels";
import { systemNameKey } from "./systemName";

type Target = { name: string; kind: SystemKind };

/** Automatic grouping only covers an unambiguous functional type. */
export function routeSetupTarget(medium: InfraMedium): Target | null {
  const group = systemOfMedium(medium);
  if (!group || group === "other") return null;
  const kind = group === "network" ? "networking" : group === "drainage" ? "wastewater" : group;
  return { kind, name: SYSTEM_KIND_LABEL[kind] };
}

/** A member can still review a separate system of this kind in the individual picker. */
export function routeSetupConflict(target: Target, active: readonly Target[]): boolean {
  const key = systemNameKey(target.name);
  return active.some(row => row.kind === target.kind || systemNameKey(row.name) === key);
}
