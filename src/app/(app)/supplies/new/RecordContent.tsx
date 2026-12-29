import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listPartOptions, listStoragePlaces } from "@/server/queries/inventory/list";
import { listAssetOptions } from "@/server/queries/inventory/detail";
import { EMPTY_PART, PartForm } from "../PartForm";

export const metadata: Metadata = { title: "New supply" };

/** `/supplies/new` — define a consumable. Defining it adds no stock; a movement does that. */
export default async function NewPartPage() {
  const session = await requireSessionPage("/supplies/new");
  const { db } = pageContext();

  return (
    <PageScroll>
      <p className="text-sm text-ink-2">Start with a name and how you count it.</p>
      <PartForm
        accountId={session.user.id}
        initial={EMPTY_PART}
        storagePlaces={listStoragePlaces(db).map((place) => ({
          value: place.id,
          label: place.name,
          hint: place.locationName ?? undefined,
        }))}
        componentOptions={listPartOptions(db, { excludeKits: true }).map((part) => ({
          value: part.id,
          label: part.name,
          hint: part.spec ?? part.unit,
        }))}
        assetOptions={listAssetOptions(db).map((asset) => ({
          value: asset.id,
          label: asset.name,
          hint: asset.locationName ?? undefined,
        }))}
      />
    </PageScroll>
  );
}
