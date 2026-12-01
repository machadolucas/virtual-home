import type { Route, RoutePointPlace } from "./types";

/** Preserve each vertex's location; only old in-memory drafts inherit from their spans. */
export function routePointPlace(route: Pick<Route, "pointPlaces" | "segments">, index: number): RoutePointPlace {
  return route.pointPlaces?.[index] ??
    route.segments[Math.min(index, Math.max(0, route.segments.length - 1))] ??
    { floorId: null, roomId: null };
}

/** Deleting a fixed endpoint leaves its connected runs and their recorded paths in place. */
export function unlinkRouteEndpoint(route: Route, endpointId: string): Route {
  if (route.fromEndpointId !== endpointId && route.toEndpointId !== endpointId) return route;
  return {
    ...route,
    ...(route.fromEndpointId === endpointId ? { fromEndpointId: null } : {}),
    ...(route.toEndpointId === endpointId ? { toEndpointId: null } : {}),
  };
}
