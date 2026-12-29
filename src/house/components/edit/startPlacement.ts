"use client";
/**
 * Starting a placement for equipment that has none yet.
 *
 * This is the missing half of edit mode: `toggleEdit` could only ever adjust an existing
 * placement, so equipment imported from Home Assistant had no way into the editor at all — it was
 * absent from the tree and from search (both of which read `placements`), and `E` had nothing to
 * act on. The draft this builds is a *starting point*, not a claim about where the thing is: the
 * user drags or types the real position before saving.
 */
import { confirmEditSwitch, requestEditSwitch } from "./confirmSwitch";
import { revealPointInSection } from "../equipmentFrame";
import type { HouseRuntime } from "@/house/runtime";
import type { PlaceableEquipment } from "@/house/store/dataApi";
import type { FloorId, RoomId, Vec3 } from "@/house/model/types";
import { roomAt } from "@/house/model/manifestIndex";

/** Mean of a footprint ring — good enough for "somewhere in this room, now move me". */
function ringCentre(ring: readonly [number, number][]): [number, number] {
  let x = 0;
  let z = 0;
  for (const [px, pz] of ring) {
    x += px;
    z += pz;
  }
  return [x / ring.length, z / ring.length];
}

/**
 * Where a new marker appears before the user moves it: the middle of the selected room when a room
 * is selected, otherwise the middle of the active floor's own extent. Never (0, 0, 0), which on
 * this coordinate system is a corner of the house and reads as a bug.
 */
export function initialPosition(
  runtime: HouseRuntime,
  floorId: FloorId,
): { position: Vec3; roomId: string | null } {
  const s = runtime.store.getState();
  const index = s.index;
  if (!index) return { position: [0, 0, 0], roomId: null };

  const floorElevation = index.floors.get(floorId)?.elevation ?? 0;

  const selection = s.selection;
  if (selection?.kind === "room") {
    const room = index.rooms.get(selection.id);
    if (room && room.floorId === floorId) {
      const [x, z] = ringCentre(room.footprint.outer as readonly [number, number][]);
      return { position: [x, room.floorElevation, z], roomId: room.id };
    }
  }

  const rooms = index.roomsByFloor.get(floorId) ?? [];
  if (rooms.length > 0) {
    // Mean of the floor's room centres: inside the building, and stable regardless of which room
    // happens to be first in the manifest.
    let x = 0;
    let z = 0;
    for (const room of rooms) {
      const [rx, rz] = ringCentre(room.footprint.outer as readonly [number, number][]);
      x += rx;
      z += rz;
    }
    const cx = x / rooms.length;
    const cz = z / rooms.length;
    return { position: [cx, floorElevation, cz], roomId: roomAt(index, floorId, cx, cz) };
  }

  const min = index.manifest.bounds.min;
  const max = index.manifest.bounds.max;
  const cx = ((min?.[0] ?? 0) + (max?.[0] ?? 0)) / 2;
  const cz = ((min?.[2] ?? 0) + (max?.[2] ?? 0)) / 2;
  return { position: [cx, floorElevation, cz], roomId: roomAt(index, floorId, cx, cz) };
}

/**
 * Browsing a room doesn't change the canvas selection. Use the assignment
 * shown on the row, including when a search has crossed room boundaries.
 * The separate Add form can supply a placeable item without a room hint.
 */
export async function requestCatalogPlacement(
  runtime: HouseRuntime, equipment: PlaceableEquipment, expectedRoomId?: RoomId | null,
): Promise<boolean> {
  const { modelId, fingerprint, index, roomAssignments } = runtime.store.getState();
  const original = roomAssignments.find(row => row.assetId === equipment.assetId);
  const roomId = expectedRoomId === undefined ? original?.roomId ?? null : expectedRoomId;
  const currentItem = () => {
    const state = runtime.store.getState();
    const assignment = state.roomAssignments.find(row => row.assetId === equipment.assetId);
    const item = state.placeable.find(row => row.assetId === equipment.assetId);
    if (!modelId || !fingerprint || !index || index.modelId !== modelId ||
        state.modelId !== modelId || state.fingerprint !== fingerprint || state.index !== index ||
        state.roomEquipmentLoad?.fingerprint !== fingerprint || state.roomEquipmentLoad.status !== "ready" ||
        !item || item.name !== equipment.name || item.category !== equipment.category || item.status !== equipment.status ||
        (assignment && assignment.name !== item.name) || (assignment?.roomId ?? null) !== roomId ||
        assignment?.sourcePlacementId !== original?.sourcePlacementId ||
        state.placements.some(placement => placement.equipmentId === item.assetId)) return null;
    return item;
  };
  const unavailable = () => runtime.store.getState().announce(
    "This equipment or its room is unavailable. Refresh the house before placing it.",
  );
  if (!currentItem()) {
    unavailable();
    return false;
  }
  let started = false;
  await requestEditSwitch(runtime, () => {
    // Saving a previous edit can change the model, assignment or position.
    const item = currentItem();
    if (!item || !startPlacement(runtime, item, roomId)) return unavailable();
    const state = runtime.store.getState();
    if (!state.canvasUnavailable && runtime.camera) {
      if (!state.layers.equipment) state.setLayer("equipment", true);
      // Entering edit mode synchronously removes transient focus. Only a higher
      // floor still hidden by manual isolation needs a new viewing context.
      const draft = state.editing;
      if (roomId && draft) revealPointInSection(state, draft.physical);
      if (roomId && draft && runtime.index?.hiddenGroups.has(draft.floorId)) {
        runtime.store.setState({
          activeFloorId: draft.floorId, selection: { kind: "room", id: roomId }, focusSelection: null,
        });
        void runtime.camera.frameRoom(roomId);
      }
    }
    started = true;
  });
  return started;
}

/** No assignment is supplied when adding new equipment or a tree. */
export function startPlacement(runtime: HouseRuntime, equipment: PlaceableEquipment, assignedRoomId?: RoomId | null): boolean {
  const s = runtime.store.getState();
  const index = s.index;
  if (s.editorSaving || s.furnishingsEditing || !index || !s.modelId) return false;
  if (!confirmEditSwitch(runtime)) return false;

  const selectedFloor=s.selection?.kind==="room"?index.rooms.get(s.selection.id)?.floorId:s.selection?.kind==="floor"?s.selection.id:null;
  const room = assignedRoomId ? index.rooms.get(assignedRoomId) : undefined;
  const floorId = room?.floorId ?? selectedFloor ?? s.activeFloorId ?? index.floorOrder[0] ?? null;
  if (!floorId) return false;

  let seed: { position: Vec3; roomId: RoomId | null };
  if (assignedRoomId) {
    // The label anchor stays inside concave footprints. Only use its X/Z,
    // since label height is unrelated to the room's physical floor datum.
    const point = index.roomAnchors.get(assignedRoomId)?.point;
    if (!room || !point || !index.floors.has(floorId) ||
        roomAt(index, floorId, point[0], point[2]) !== assignedRoomId) return false;
    seed = { position: [point[0], room.floorElevation, point[2]], roomId: assignedRoomId };
  } else {
    seed = initialPosition(runtime, floorId);
  }
  const { position, roomId } = seed;

  s.beginEdit({
    placementId: null,
    equipmentId: equipment.assetId,
    modelId: s.modelId,
    name: equipment.name,
    category: equipment.category,
    physical: position,
    rotationYDeg: 0,
    mount: { kind: "floor", height: 0 },
    floorId,
    roomId,
    surfaceId: null,
    locationNote: "",
    photoId: null,
    symbol: null,
    dirty: false,
  });
  s.announce(
    `Placing ${equipment.name}. Drag on the 3D view, or type the position in the inspector, then save.`,
  );
  return true;
}
