import { isRunVisibleOn } from "@/features/projects/renovationDate";
import type { Route, RouteId, RouteKind, RouteSystem } from "./types";

interface RouteScope {
  activeRoutesOnly: boolean;
  renovationDate: string | null;
}

export interface RouteVisibility extends RouteScope {
  layers: { routes: boolean };
  routeDraft: { id: RouteId } | null;
  visibleSystems: Readonly<Record<RouteSystem, boolean>>;
  visibleRouteKinds: Readonly<Record<RouteKind, boolean>>;
}

/** Service status is independent of path confidence and whether flow direction is known. */
export function isActivePipeOrDuct(route: Pick<Route, "kind" | "lifecycle" | "flowState">): boolean {
  return route.lifecycle === "installed" && route.flowState === "active" &&
    (route.kind === "pipe" || route.kind === "duct");
}

function excludedByActiveOnly(route: Route, scope: RouteScope): boolean {
  return scope.activeRoutesOnly && !isActivePipeOrDuct(route);
}

function excludedByDate(route: Route, scope: RouteScope): boolean {
  return !isRunVisibleOn(route, scope.renovationDate);
}

/** Available legend choices must survive their own kind and system switches. */
export function routeInViewScope(route: Route, scope: RouteScope): boolean {
  return !excludedByActiveOnly(route, scope) && !excludedByDate(route, scope);
}

type RouteBlocker = "layer" | "kind" | "system" | "active-only" | "date" | "draft";

const VISIBILITY_RULES: ReadonlyArray<{
  blocker: RouteBlocker;
  excludes: (route: Route, view: RouteVisibility) => boolean;
}> = [
  { blocker: "layer", excludes: (_route, view) => !view.layers.routes },
  { blocker: "kind", excludes: (route, view) => !view.visibleRouteKinds[route.kind] },
  { blocker: "system", excludes: (route, view) => !view.visibleSystems[route.system] },
  { blocker: "active-only", excludes: excludedByActiveOnly },
  { blocker: "date", excludes: excludedByDate },
  { blocker: "draft", excludes: (route, view) => route.id === view.routeDraft?.id },
];

export function routeVisibilityBlockers(route: Route, view: RouteVisibility): RouteBlocker[] {
  return VISIBILITY_RULES.filter(({ excludes }) => excludes(route, view)).map(({ blocker }) => blocker);
}

export function isRouteVisible(route: Route, view: RouteVisibility): boolean {
  return !VISIBILITY_RULES.some(({ excludes }) => excludes(route, view));
}

export function hasFrameablePath(route: Route): boolean {
  return !route.needsReconciliation && route.points.length >= 2 &&
    route.points.every((point) => point.length === 3 && point.every(Number.isFinite));
}

export function canShowRouteInView(route: Route, blockers: readonly RouteBlocker[]): boolean {
  return blockers.length > 0 && (route.lifecycle === "installed" || route.lifecycle === "planned") &&
    route.removedAt == null && hasFrameablePath(route) &&
    blockers.every((blocker) => blocker === "layer" || blocker === "kind" || blocker === "system");
}
