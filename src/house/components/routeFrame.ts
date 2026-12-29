import { canShowRouteInView, hasFrameablePath, isRouteVisible, routeVisibilityBlockers } from "../model/routeVisibility";
import type { RouteId } from "../model/types";
import type { HouseRuntime } from "../runtime";
import { requestEditSwitch } from "./edit/confirmSwitch";

/** Frame a browser result without changing which period or service state the user is studying. */
export function frameBrowserRoute(
  runtime: HouseRuntime, id: RouteId, clearFurniture: () => void, onInspect?: () => void,
) {
  const { modelId, fingerprint } = runtime.store.getState();
  return requestEditSwitch(runtime, () => {
    // Saving or discarding an edit can replace the run or its entire model.
    const state = runtime.store.getState();
    const route = state.routes.find((item) => item.id === id);
    if (!route || route.modelId !== modelId || state.modelId !== modelId || state.fingerprint !== fingerprint ||
        !hasFrameablePath(route) || state.routeDraft?.id === id) {
      state.announce("This route is unavailable on the current house map.");
      return;
    }

    const blockers = routeVisibilityBlockers(route, state);
    const selection = { kind: "route" as const, id };
    clearFurniture();
    if (!blockers.length) {
      runtime.select(selection, { frame: true });
    } else if (canShowRouteInView(route, blockers)) {
      // showRouteInView rechecks the selection. Move the camera only after the switches are on.
      runtime.select(selection, { focus: true });
      state.showRouteInView(id);
      const current = runtime.store.getState();
      if (current.selection?.kind === "route" && current.selection.id === id && isRouteVisible(route, current)) {
        void runtime.camera?.frameSelection();
      }
    } else {
      // The inspector explains the active filter. Framing an invisible route would show empty space.
      runtime.select(selection);
    }
    onInspect?.();
  });
}
