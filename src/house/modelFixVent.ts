import type { Route, Vec3 } from "./model/types";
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

/** Without a stable ID, an exact and unique endpoint in the same model is the only safe fallback. */
export function currentFittingPoint(route: Route, mark: Fitting, comparable: boolean): Vec3 | undefined {
  if (!comparable || route.id !== mark.routeId) return undefined;
  const index = route.points.flatMap((point, i) => {
    if (mark.targetPointId) return route.pointIds?.[i] === mark.targetPointId ? [i] : [];
    const kind = route.pointKinds?.[i];
    if (kind !== "outlet" && ((kind !== undefined && kind !== "vertex") || (i !== 0 && i !== route.points.length - 1))) return [];
    const place = route.pointPlaces?.[i];
    if ((place?.roomId && place.roomId !== mark.roomId) || (place?.floorId && place.floorId !== mark.floorId)) return [];
    const [x, y, z] = mark.modeledPosition;
    return Math.hypot(point[0] - x, point[1] - y, point[2] - z) <= 0.001 ? [i] : [];
  });
  return index.length === 1 ? route.points[index[0]!] : undefined;
}
