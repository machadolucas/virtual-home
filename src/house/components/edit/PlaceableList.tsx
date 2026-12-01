"use client";
import { requestEditSwitch } from "./confirmSwitch";
/**
 * "Not placed yet" — the equipment that exists in the household but has no position in the model.
 *
 * This is the entry point edit mode was missing. Everything else in the workspace reads
 * `placements`, so a device imported from Home Assistant appeared nowhere and there was no button
 * anywhere that would start placing it; `E` looked broken because it had nothing selected to act
 * on. The list states the count plainly rather than hiding when it is long — with hundreds of
 * imported devices, "and 240 more" is the honest thing to say.
 */
import { useId, useMemo, useState } from "react";
import Link from "next/link";
import { MapPin } from "lucide-react";
import { Input } from "@/ui";
import { useHouseRuntime, useHouseStore, useShallow } from "../../hooks/useHouseStore";
import { startPlacement } from "./startPlacement";
import { placeableRows, propertyTerms, visiblePlaceableRows } from "../../model/propertySearch";
import type { PlaceableEquipment } from "../../store/dataApi";

/** How many rows to render before asking the user to narrow the list. */
const VISIBLE_LIMIT = 12;

export function PlaceableList({ items, searching = false }: { items?: PlaceableEquipment[]; searching?: boolean }) {
  const runtime = useHouseRuntime();
  const { placeable, saving } = useHouseStore(
    useShallow((s) => ({ placeable: s.placeable, saving: s.editorSaving })),
  );
  const [query, setQuery] = useState("");
  const [browseOpen, setBrowseOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(true);
  const expanded = searching ? searchOpen : browseOpen;
  const listId = useId();
  const catalog = items ?? placeable;
  const matches = useMemo(() => {
    if (items || !query.trim()) return catalog;
    return visiblePlaceableRows(placeableRows(catalog, [], []), undefined, propertyTerms(query));
  }, [catalog, items, query]);

  if (catalog.length === 0) return null;

  const shown = matches.slice(0, VISIBLE_LIMIT);

  return (
    <section aria-label="Equipment not placed yet" className="flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => searching ? setSearchOpen(!expanded) : setBrowseOpen(!expanded)}
        className="flex min-h-8 items-center justify-between rounded px-1 text-left text-xs font-medium text-ink hover:bg-surface-3"
      >
        <span>Not placed yet</span>
        <span className="rounded-full bg-surface-3 px-1.5 text-[10px] text-ink-2">
          {matches.length}
        </span>
      </button>

      <div id={listId} hidden={!expanded}>
        <div className="flex flex-col gap-1">
          {!items && (catalog.length > VISIBLE_LIMIT || query) ? (
            <Input
              type="search"
              inputSize="sm"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder="Filter…"
              aria-label="Filter equipment that is not placed yet"
            />
          ) : null}

          {shown.length === 0 ? (
            <p className="px-1 text-xs text-ink-3">Nothing matches that.</p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {shown.map((equipment) => (
                <li key={equipment.assetId} className="flex items-center gap-1">
                  <Link href={`/equipment/${encodeURIComponent(equipment.assetId)}`} scroll={false}
                    className="min-w-0 flex-1 truncate py-2 text-xs text-accent-text hover:underline"
                    aria-label={`Open record for ${equipment.name}`} title={equipment.name}>
                    {equipment.name}
                    {equipment.locationName ? (
                      <span className="ml-1 text-[10px] text-ink-3">{equipment.locationName}</span>
                    ) : null}
                  </Link>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void requestEditSwitch(runtime,()=>{startPlacement(runtime,equipment);})}
                    className="flex min-h-7 shrink-0 items-center gap-1 rounded border border-line px-1.5 text-[11px] font-medium text-ink hover:bg-surface-3 disabled:opacity-50"
                    // "Place" alone is the same name on every row; the equipment has to be in the
                    // accessible name for a screen reader (or a test) to tell the buttons apart.
                    aria-label={`Place ${equipment.name} in the model`}
                    title={
                      !saving
                        ? `Place ${equipment.name} in the model`
                        : "Wait for the current save to finish"
                    }
                  >
                    <MapPin aria-hidden="true" className="size-3" />
                    Place
                  </button>
                </li>
              ))}
            </ul>
          )}

          {matches.length > shown.length ? (
            <p className="px-1 text-[10px] text-ink-3">
              {matches.length - shown.length} more. {items ? "Narrow the property search." : "Narrow the filter."}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
