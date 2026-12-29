import { houseRouteHref } from "@/house/store/urlSync";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";

type Scope = { routeId?: string; systemId?: string };

/** Do not silently choose one of two destinations or fall back to the full list. */
export function systemsScope(search: Pick<URLSearchParams, "getAll">): Scope {
  const routes = search.getAll("route");
  const systems = search.getAll("system");
  if (routes.length) return { routeId: routes.length === 1 && !systems.length ? routes[0] : "" };
  return { systemId: systems.length > 1 ? "" : systems[0] };
}

export type RouteFocus = { route: SystemRoute; system: SystemRow | null; href: string };

/** A route may have moved to another system since House last read it. Use the
 * current, reconciled catalogue, never the displayed name or the medium family. */
export function resolveRouteFocus(
  routeId: string,
  routes: ReadonlyMap<string | null, SystemRoute[]>,
  systems: readonly SystemRow[],
): RouteFocus | null {
  const href = routeId.length <= 64 && houseRouteHref(routeId);
  if (!href) return null;
  for (const [systemId, group] of routes) {
    const route = group.find(item => item.id === routeId);
    if (!route) continue;
    if (systemId !== route.systemId || !route.available || route.lifecycle === "removed") return null;
    if (systemId === null) return { route, system: null, href };
    const system = systems.find(item => item.id === systemId);
    return system ? { route, system, href } : null;
  }
  return null;
}
