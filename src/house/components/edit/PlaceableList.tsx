"use client";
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
import { requestCatalogPlacement } from "./startPlacement";
import { PLACEMENT_PAGE, placeablePage, placeableRows, propertyTerms, visiblePlaceableRows, type PlaceableRow } from "../../model/propertySearch";

export function PlaceableList({ items, searching = false }: { items?: PlaceableRow[]; searching?: boolean }) {
  const runtime = useHouseRuntime();
  const { placeable, saving, status } = useHouseStore(
    useShallow((s) => ({ placeable: s.placeable, saving: s.editorSaving,
      status: s.roomEquipmentLoad && s.roomEquipmentLoad.fingerprint === s.fingerprint ? s.roomEquipmentLoad.status : null })),
  );
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PLACEMENT_PAGE);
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

  const { shown, more } = placeablePage(matches, limit);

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
          {status !== "ready" && <p role="status" className="text-xs text-ink-2">
            {status === "partial" ? "Refresh the house to check positions before placing equipment." : "Checking positions…"}
          </p>}
          {!items && (catalog.length > PLACEMENT_PAGE || query) ? (
            <Input
              type="search"
              inputSize="sm"
              value={query}
              onChange={event => { setQuery(event.currentTarget.value); setLimit(PLACEMENT_PAGE); }}
              placeholder="Filter…"
              aria-label="Filter equipment that is not placed yet"
            />
          ) : null}

          {shown.length === 0 ? (
            <p className="px-1 text-xs text-ink-3">Nothing matches that.</p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {shown.map(({ item: equipment, hint }, index) => (
                <li key={equipment.assetId} className="flex items-center gap-1">
                  <Link href={`/equipment/${encodeURIComponent(equipment.assetId)}`} scroll={false} prefetch={false}
                    className="min-w-0 flex-1 py-2 text-xs text-accent-text hover:underline [overflow-wrap:anywhere]"
                    aria-label={`Open record for ${equipment.name}`} title={equipment.name} aria-describedby={`${listId}-hint-${index}`}>
                    {equipment.name}
                    <span id={`${listId}-hint-${index}`} className="block text-[11px] text-ink-3">{hint}</span>
                  </Link>
                  <button
                    type="button"
                    disabled={saving || status !== "ready"}
                    onClick={() => void requestCatalogPlacement(runtime, equipment, items ? equipment.assignedRoomId ?? null : undefined)}
                    className="flex min-h-11 shrink-0 items-center gap-1 rounded border border-line px-2 text-xs font-medium text-ink hover:bg-surface-3 disabled:opacity-50 md:min-h-8"
                    aria-describedby={`${listId}-hint-${index}`}
                    // "Place" alone is the same name on every row; the equipment has to be in the
                    // accessible name for a screen reader (or a test) to tell the buttons apart.
                    aria-label={`Place ${equipment.name} in the model`}
                    title={
                      status !== "ready" ? "Equipment positions are unavailable." : !saving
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

          {more > 0 ? (
            <button type="button" className="min-h-11 rounded px-2 text-left text-xs font-medium text-accent-text hover:bg-surface-3 md:min-h-8"
              onClick={() => setLimit(current => current + PLACEMENT_PAGE)}>
              Show {more} more · {shown.length} of {matches.length} shown
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
