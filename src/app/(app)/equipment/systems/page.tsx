import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { pageContext } from "@/server/queries/settings/household";
import { listLocationOptions } from "@/server/queries/assets/list";
import { listSystems, systemEquipmentOptions } from "@/server/queries/assets/systems";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { readModelGroups } from "@/server/queries/assets/modelGroups";
import { equipmentHouseDestinations } from "@/server/queries/equipmentHouse";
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
  const units = equipmentHouseDestinations(db, systems.flatMap(system => system.members.map(member => member.assetId)));
  const places = mappedHouseLocations(db, [...new Set(systems.flatMap(system => system.declaredLocations.map(place => place.id)))]);
  const assets = systemEquipmentOptions(db).map((unit) => ({
    value: unit.id,
    label: unit.name,
    coverageRoomId: unit.coverageRoomId,
    hint: [
      unit.status === "planned" && ASSET_STATUS_LABEL.planned,
      equipmentPlace(unit),
      [unit.manufacturer, unit.model].filter(Boolean).join(" "),
      CATEGORY_LABEL[unit.category],
    ].filter(Boolean).join(" · "),
  }));
  const locations = listLocationOptions(db).map((place) => ({
    value: place.id,
    label: place.name,
    hint: [place.parentName, place.kind].filter(Boolean).join(" · "),
  }));

  return <SystemsView systems={systems} assets={assets} locations={locations}
    accountId={session.user.id} candidates={houseGroupCandidates(db, undefined, models)}
    models={readModelGroups(db, models)}
    routes={Map.groupBy(listSystemRoutes(db), route => route.systemId)}
    units={units} places={places} work={readSystemWork(db, systems, today)}
    memberWork={readMemberWork(db, systems, today)} />;
}
