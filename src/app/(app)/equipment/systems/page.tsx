import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { pageContext } from "@/server/queries/settings/household";
import { listLocationOptions } from "@/server/queries/assets/list";
import { listSystems, systemEquipmentOptions } from "@/server/queries/assets/systems";
import { ASSET_STATUS_LABEL, CATEGORY_LABEL } from "@/features/assets/labels";
import { equipmentPlace } from "./place";
import { SystemsView } from "./SystemsView";

export const metadata: Metadata = { title: "Systems" };

export default async function SystemsPage() {
  await requireSessionPage("/equipment/systems");
  const { db } = pageContext();
  const assets = systemEquipmentOptions(db).map((unit) => ({
    value: unit.id,
    label: unit.name,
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

  return <SystemsView systems={listSystems(db)} assets={assets} locations={locations} />;
}
