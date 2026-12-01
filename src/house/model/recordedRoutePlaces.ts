import { displayNameForNode, type HouseLabelPreferences } from "./labelPreferences";
import type { ManifestIndex } from "./manifestIndex";
import { routePointPlace } from "./routePlaces";
import type { Route, RoutePointPlace } from "./types";

/** Places in recorded vertex order. Keep returns and unspecified spans; never interpolate a room. */
export function recordedRoutePlaces(
  route: Pick<Route, "points" | "pointPlaces" | "segments">, index: ManifestIndex, labels: HouseLabelPreferences,
): string[] {
  const names: string[] = [];
  let previous: RoutePointPlace | undefined;
  for (let i = 0; i < route.points.length; i++) {
    const place = routePointPlace(route, i);
    if (previous && place.floorId === previous.floorId && place.roomId === previous.roomId) continue;
    previous = place;
    const floor = place.floorId ? index.floors.get(place.floorId) : undefined;
    const room = place.roomId ? index.rooms.get(place.roomId) : undefined;
    const floorName = floor ? displayNameForNode(floor.id, floor.name, labels) : null;
    const building = floor && index.buildings.size > 1 ? index.buildings.get(floor.buildingId) : undefined;
    const buildingName = building ? displayNameForNode(building.id, building.name, labels) : null;
    const roomName = room && (!place.floorId || room.floorId === place.floorId)
      ? displayNameForNode(room.id, room.name, labels) : null;
    if (roomName) {
      names.push([roomName, floorName ?? "Floor not recorded", buildingName].filter(Boolean).join(" · "));
    } else if (floorName) {
      names.push([floorName, buildingName, place.roomId ? "Room assignment unavailable" : "Room not recorded"].filter(Boolean).join(" · "));
    } else {
      names.push(place.floorId || place.roomId ? "Location unavailable" : "Location not recorded");
    }
  }
  return names;
}
