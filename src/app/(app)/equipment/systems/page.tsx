import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { pageContext } from "@/server/queries/settings/household";
import { listLocationOptions } from "@/server/queries/assets/list";
import { listSystems, systemEquipmentOptions } from "@/server/queries/assets/systems";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { readModelGroups } from "@/server/queries/assets/modelGroups";
import { systemHouseData } from "@/server/queries/equipmentHouse";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { mappedHouseLocations } from "@/server/queries/houseLocations";
import { readMemberWork, readSystemWork } from "@/server/queries/maintenance/systemWork";
import { listSystemRoutes } from "@/server/queries/assets/systemRoutes";
import { ASSET_STATUS_LABEL, CATEGORY_LABEL } from "@/features/assets/labels";
import { equipmentPlace } from "./place";
import { SystemsView } from "./SystemsView";

export const metadata: Metadata = { title: "Systems" };

export default async function SystemsPage() {
  const session = await requireSessionPage("/equipment/systems");
  const { db, today } = pageContext();
  const systems = listSystems(db);
  const models = equipmentModels(db);
  const { symbols, destinations: units } = systemHouseData(db, systems.flatMap(system => system.members.map(member => member.assetId)));
  const places = mappedHouseLocations(db, [...new Set(systems.flatMap(system => system.declaredLocations.map(place => place.id)))]);
  function productHint(id: string) {
    const model = models.get(id);
    const symbol = symbols.get(id);
    return [[...new Set([model?.manufacturer, model?.modelName, model?.modelCode, model?.productCode])]
      .filter(Boolean).join(" "), symbol && SYMBOL_LABEL[symbol]].filter(Boolean).join(" · ");
  }
  const assets = systemEquipmentOptions(db).map(unit => {
    return {
      value: unit.id,
      label: unit.name,
      coverageRoomId: unit.coverageRoomId,
      hint: [
        unit.status === "planned" && ASSET_STATUS_LABEL.planned,
        equipmentPlace(unit),
        productHint(unit.id),
        CATEGORY_LABEL[unit.category],
      ].filter(Boolean).join(" · "),
    };
  });
  const locations = listLocationOptions(db).map((place) => ({
    value: place.id,
    label: place.name,
    hint: [place.parentName, place.kind].filter(Boolean).join(" · "),
  }));

  const available = new Set(assets.map(row => row.value));
  const historical = new Map<string, string>();
  for (const system of systems) for (const member of system.members) {
    if (!available.has(member.assetId)) historical.set(member.assetId, productHint(member.assetId));
  }
  return <SystemsView systems={systems} assets={assets} historicalHints={historical} locations={locations}
    accountId={session.user.id} candidates={houseGroupCandidates(db, undefined, models, symbols)}
    models={readModelGroups(db, models)}
    routes={Map.groupBy(listSystemRoutes(db), route => route.systemId)}
    units={units} places={places} work={readSystemWork(db, systems, today)}
    memberWork={readMemberWork(db, systems, today)} />;
}
