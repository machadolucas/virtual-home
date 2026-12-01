"use client";
import type { Route } from "next";

import { startTransition, useEffect, useOptimistic, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Search, X } from "lucide-react";
import { IconButton, Input, SegmentedControl } from "@/ui";
import { SUPPLY_FILTERS, SUPPLY_FILTER_LABEL, type SupplyFilter } from "@/features/inventory/labels";

/**
 * The filter row for `/supplies`.
 *
 * Filter and search live in the **URL**, not in component state: that is the rule `DataTable` is
 * built around, and it means a filtered list is a link you can send to the other member of the
 * household. The typing is debounced so every keystroke is not a navigation.
 */
export function SuppliesFilters({
  counts,
  filter,
}: {
  counts: Record<SupplyFilter, number>;
  filter: SupplyFilter;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const [selectedFilter, showFilter] = useOptimistic(filter);
  const searchInput = useRef<HTMLInputElement>(null);
  const currentQuery = params.get("q") ?? "";
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The box is **controlled**, and follows the URL only when the URL changed for a reason that is
  // not this box. It used to be uncontrolled with `key={currentQuery}`, which remounted it on this
  // component's own debounced push — stealing the caret 250 ms after every pause in typing. The
  // comment there argued the remount was what kept an uncontrolled input honest; it was the bug.
  const [draftQuery, setDraftQuery] = useState(currentQuery);
  const pushedQuery = useRef(currentQuery);

  useEffect(() => {
    if (currentQuery !== pushedQuery.current) {
      pushedQuery.current = currentQuery;
      setDraftQuery(currentQuery);
    }
  }, [currentQuery]);

  function cancelSearch() {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }

  // A pending keystroke must not replay over browser history or a different page.
  useEffect(() => {
    window.addEventListener("popstate", cancelSearch);
    return () => {
      window.removeEventListener("popstate", cancelSearch);
      cancelSearch();
    };
  }, []);

  function apply(nextFilter: SupplyFilter, query: string) {
    cancelSearch();
    const search = new URLSearchParams(params.toString());
    if (nextFilter === "all") search.delete("filter");
    else search.set("filter", nextFilter);
    if (query === "") search.delete("q");
    else search.set("q", query);
    pushedQuery.current = query;
    const suffix = search.toString();
    startTransition(() => {
      showFilter(nextFilter);
      router.replace((suffix ? `${pathname}?${suffix}` : pathname) as Route, { scroll: false });
    });
  }

  function onType(value: string) {
    setDraftQuery(value);
    cancelSearch();
    timer.current = setTimeout(() => apply(selectedFilter, value), 250);
  }

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <SegmentedControl
        ariaLabel="Filter supplies"
        value={selectedFilter}
        onValueChange={(value) => apply(value, draftQuery)}
        items={SUPPLY_FILTERS.map((filter) => ({
          value: filter,
          label:
            counts[filter] === 0
              ? SUPPLY_FILTER_LABEL[filter]
              : `${SUPPLY_FILTER_LABEL[filter]} (${counts[filter]})`,
        }))}
      />
      <div className="sm:w-72">
        <Input
          ref={searchInput}
          aria-label="Search supplies"
          type="search"
          value={draftQuery}
          onChange={(event) => onType(event.target.value)}
          placeholder="Name, code, shelf, equipment…"
          icon={<Search aria-hidden="true" />}
          trailing={
            draftQuery === "" ? undefined : (
              <IconButton
                label="Clear search"
                variant="ghost"
                size="sm"
                icon={<X aria-hidden="true" />}
                onClick={() => {
                  setDraftQuery("");
                  apply(selectedFilter, "");
                  searchInput.current?.focus();
                }}
              />
            )
          }
        />
      </div>
    </div>
  );
}
