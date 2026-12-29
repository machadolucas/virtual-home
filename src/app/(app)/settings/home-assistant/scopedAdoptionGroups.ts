import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { adoptionKind } from "./adoptionGroups";
import { confirmedRoom, type PickedDevice } from "./importBatch";
import type { BrowserDevice } from "./RegistryBrowser";

export type ReviewKind = NonNullable<PickedDevice["guided"]>;

/** One-time placement must fit a single duplicate check. A larger ready review
 * can use the normal 50-device save chunks and still fit in one system. */
export function reviewLimit(kind: ReviewKind) {
  return kind === "place" ? 50 : SYSTEM_MEMBER_LIMIT;
}

/** Narrow the full-catalog server assessment. Filtering never promotes a device. */
export function scopedKind(device: BrowserDevice, targetIds: ReadonlySet<string>, destinationId?: string): BrowserDevice["adoption"] {
  const kind = adoptionKind(device);
  if (!kind) return;
  const room = confirmedRoom(device);
  if (destinationId && kind !== "place" && room !== destinationId) return;
  if (kind === "match" && (!device.possible || !targetIds.has(device.possible.id) ||
    device.possible.roomId !== room)) return "check";
  return kind;
}

/** The filtered result map still includes devices beyond the list display limit. */
export function scopedAdoption(devices: Iterable<BrowserDevice>, targetIds: ReadonlySet<string>, destinationId?: string) {
  const groups: Record<ReviewKind, BrowserDevice[]> = { ready: [], match: [], place: [] };
  let check = 0;
  for (const device of devices) {
    const kind = scopedKind(device, targetIds, destinationId);
    if (kind === "check") check++;
    else if (kind) groups[kind].push(device);
  }
  return { ...groups, check };
}
