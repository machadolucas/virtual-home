import { productKey } from "@/domain/productKey";
import type { importTargets } from "@/server/queries/ha/importReview";
import type { BrowserDevice } from "./RegistryBrowser";

export type ImportTarget = ReturnType<typeof importTargets>[number];

type DeviceContext = Pick<BrowserDevice, "owners" | "entryType" | "manufacturer" | "model" |
  "suggestedLocationId" | "suggestedLocationSource">;

/** Rank the frozen list once for this editor. Ties keep the server's name and ID
 * order. A match explains a position in the list and never selects a unit. */
export function rankImportTargets(
  assets: readonly ImportTarget[], device: DeviceContext, destinationId?: string,
): ImportTarget[] {
  const owners = new Map(device.owners.map(owner => [owner.id, owner]));
  const physical = device.entryType !== "service";
  const confirmed = physical && device.suggestedLocationSource === "confirmed" ? device.suggestedLocationId : null;
  const conflict = destinationId && confirmed && destinationId !== confirmed;
  const product = physical && !conflict ? productKey(device.manufacturer, device.model) : null;

  const linked: ImportTarget[] = [], both: ImportTarget[] = [], room: ImportTarget[] = [];
  const model: ImportTarget[] = [], rest: ImportTarget[] = [];
  for (const asset of assets) {
    const owner = owners.get(asset.value);
    const sameRoom = !conflict && confirmed && asset.roomId === confirmed;
    const sameProduct = product && asset.product === product;
    if (owner) linked.push(explain(asset, owner.wholeDevice ? "Already linked" : "Linked by a reading"));
    else if (sameRoom && sameProduct) both.push(explain(asset, "Same room and model"));
    else if (sameRoom) room.push(explain(asset, "Same room"));
    else if (sameProduct) model.push(explain(asset, "Same make and model"));
    else rest.push(asset);
  }
  return [...linked, ...both, ...room, ...model, ...rest];
}

function explain(asset: ImportTarget, reason: string): ImportTarget {
  return { ...asset, hint: [reason, asset.hint].filter(Boolean).join(" · ") };
}
