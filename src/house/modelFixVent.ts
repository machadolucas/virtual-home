import type { Route, RoutePointPlace, Vec3 } from "./model/types";
import type { ModelFixViewpoint } from "./modelFixTypes";

type Fitting = NonNullable<ModelFixViewpoint["fittingObservation"]>;
type Mark = Fitting | NonNullable<ModelFixViewpoint["unlistedVent"]>;

export function capturedVent(view: ModelFixViewpoint | null): Mark | undefined {
  return view?.fittingObservation ?? view?.unlistedVent;
}

export function sameMeasuredVent(a: Mark, b: Mark): boolean {
  return a.roomId === b.roomId && a.floorId === b.floorId && a.method === b.method &&
    Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2]) <= 0.00001;
}

export function currentFittingRoute(routes: readonly Route[], routeId: string): Route | undefined {
  return routes.find((route) => route.id === routeId && route.lifecycle === "installed" &&
    route.flowState === "active" && !route.needsReconciliation && route.points.length > 1);
}

interface FittingPointMatch {
  position: Vec3;
  reassignedPlace: RoutePointPlace | null;
}

function assignmentDiffers(place: RoutePointPlace, mark: Fitting): boolean {
  return (place.roomId != null && place.roomId !== mark.roomId) ||
    (place.floorId != null && place.floorId !== mark.floorId);
}

/** Without a stable ID, an exact and unique endpoint in the same model is the only safe fallback. */
export function currentFittingPoint(route: Route, mark: Fitting, comparable: boolean): FittingPointMatch | undefined {
  if (!comparable || route.id !== mark.routeId) return undefined;
  if (mark.targetPointId) {
    const ids = route.pointIds;
    const index = ids?.indexOf(mark.targetPointId) ?? -1;
    if (index < 0 || index !== ids?.lastIndexOf(mark.targetPointId)) return undefined;
    const position = route.points[index];
    if (!position) return undefined;
    const place = route.pointPlaces?.[index];
    return { position, reassignedPlace: place && assignmentDiffers(place, mark) ? place : null };
  }

  let position: Vec3 | undefined;
  const [x, y, z] = mark.modeledPosition;
  for (const [i, point] of route.points.entries()) {
    const kind = route.pointKinds?.[i];
    if (kind !== "outlet" && ((kind !== undefined && kind !== "vertex") || (i !== 0 && i !== route.points.length - 1))) continue;
    const place = route.pointPlaces?.[i];
    if (place && assignmentDiffers(place, mark)) continue;
    if (Math.hypot(point[0] - x, point[1] - y, point[2] - z) > 0.001) continue;
    if (position) return undefined;
    position = point;
  }
  return position ? { position, reassignedPlace: null } : undefined;
}
