import { productIdentifier, productKey } from "@/domain/productKey";
import { normaliseSearchText, searchTerms } from "@/features/search/terms";
import { confirmedRoom, deviceReference, deviceTitle } from "./importBatch";
import type { ImportTarget } from "./importTargets";
import type { BrowserDevice, BrowserEntity } from "./RegistryBrowser";

export type PairDevice = {
  device: BrowserDevice;
  name: string;
  reference: string;
  hint: string;
  reason?: string;
  differentRoom: boolean;
  anotherMatch?: string;
  offline?: boolean;
};

function titleKey(name: string | null) {
  const text = normaliseSearchText(name ?? "").replace(/\s+/gu, " ");
  return text === "unavailable" ? null : productIdentifier(text);
}

/** Search all visible readings, including events and diagnostics. A full
 * address must identify that reading, never a similarly named neighbour. */
export function rankPairDevices(
  unit: ImportTarget, devices: readonly BrowserDevice[], entities: Record<string, BrowserEntity[]>, query: string,
): PairDevice[] {
  if (!unit.canPair) return [];
  const terms = searchTerms(query);
  // A dotted product code such as X.2 is still a normal search term.
  const address = terms.find(term => {
    const domain = /^([a-z_]+)\.[a-z0-9_]+$/.exec(term)?.[1];
    return domain && devices.some(device => entities[device.deviceId]?.some(row => row.domain === domain));
  });
  const title = titleKey(unit.label);
  const ranked: { option: PairDevice; count: number; sameName: boolean; sameRoom: boolean }[] = [];
  for (const device of devices) {
    if (!device.canPair || device.ignored || device.entryType !== null || device.linkedAssetId || device.owners.length) continue;
    const readings = (entities[device.deviceId] ?? []).filter(row =>
      !row.ignored && row.hiddenBy === undefined && row.disabledBy === undefined);
    const name = deviceTitle(device);
    const reference = deviceReference(device, readings);
    const room = confirmedRoom(device);
    const roomName = room ? device.suggestedLocationName : null;
    const product = [device.manufacturer, device.model].filter(Boolean).join(" ");
    let matched: BrowserEntity | undefined;
    if (terms.length) {
      const text = normaliseSearchText([name, device.name, device.areaName, roomName, product].join(" "));
      const remaining = terms.filter(term => !text.includes(term));
      if (address || remaining.length) {
        matched = readings.find(row => {
          if (address && row.entityId.toLowerCase() !== address) return false;
          const label = normaliseSearchText([row.entityId, row.name].join(" "));
          return remaining.every(term => label.includes(term));
        });
        if (!matched) continue;
      }
    }

    const sameName = !!title && title === titleKey(device.nameByUser ?? device.name);
    const sameRoom = !!room && room === unit.roomId;
    const differentRoom = !!room && !!unit.roomId && !sameRoom;
    const sameModel = !!unit.product && unit.product === productKey(device.manufacturer, device.model);
    const anotherMatch = device.possible && device.possible.id !== unit.value ? device.possible.name : undefined;
    const offline = !device.liveEntityCount && device.deadEntityCount > 0;
    const clues = [sameName && "name", sameRoom && "room", sameModel && "model"].filter(Boolean);
    const reason = clues.length === 3 ? "Same name, room and model"
      : clues.length === 1 && sameModel ? "Same make and model"
      : clues.length ? `Same ${clues.join(" and ")}` : undefined;
    const hint = [
      offline && "No live readings",
      anotherMatch && `Also check ${anotherMatch} · Room and product match`,
      differentRoom ? `Different confirmed room${roomName ? ` (${roomName})` : ""}` : roomName,
      device.areaName !== roomName && device.areaName, product, reference,
      matched && matched.entityId !== reference && matched.entityId,
    ].filter(Boolean).join(" · ");
    ranked.push({
      option: { device, name, reference, hint, ...(reason && { reason }), differentRoom,
        ...(anotherMatch && { anotherMatch }), ...(offline && { offline }) },
      count: clues.length, sameName, sameRoom,
    });
  }
  // Keep alternatives searchable. Among candidates with evidence, prefer
  // those without conflicting room assignments. Never preselect even a unique match.
  ranked.sort((a, b) => Number(b.count > 0) - Number(a.count > 0)
    || Number(a.option.differentRoom) - Number(b.option.differentRoom)
    || b.count - a.count || Number(b.sameName) - Number(a.sameName) || Number(b.sameRoom) - Number(a.sameRoom)
    || a.option.name.localeCompare(b.option.name) || a.option.reference.localeCompare(b.option.reference)
    || a.option.device.deviceId.localeCompare(b.option.device.deviceId));
  return ranked.map(row => row.option);
}
