import { useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { MapPin, Search } from "lucide-react";
import { ASSET_STATUS_LABEL } from "@/features/assets/labels";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import type { EquipmentHouseDestination } from "@/server/queries/equipmentHouse";
import type { SystemMember, SystemRow } from "@/server/queries/assets/systems";
import { Button, Input, Select } from "@/ui";
import { equipmentPlace } from "./place";

export function memberDetails(member: SystemMember) {
  return [
    member.replaced ? "Replaced" : member.status !== "installed" && ASSET_STATUS_LABEL[member.status],
    equipmentPlace(member),
    member.role,
  ].filter(Boolean).join(" · ");
}

const pageSize = 12;

export function MemberList({ system, overview, units, hints }: {
  system: SystemRow;
  overview: boolean;
  units: ReadonlyMap<string, EquipmentHouseDestination>;
  hints: ReadonlyMap<string, string>;
}) {
  const [query, setQuery] = useState("");
  const [location, setLocation] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const { members } = system;
  if (!members.length) return <p className="mt-1 text-sm text-ink-2">Edit this system to add equipment.</p>;

  const terms = searchTerms(query);
  const filtering = !overview && (terms.length > 0 || Boolean(location));
  const controls = !overview && (members.length > pageSize || Boolean(query) || Boolean(location));
  const places = new Map<string, string>();
  if (controls) for (const row of members) {
    if (row.locationId && row.locationName && row.mappedKind !== "floor") {
      places.set(row.locationId, [row.parentName, row.locationName].filter(Boolean).join(" · "));
    }
  }
  const matches = filtering ? members.filter(row =>
    (!location || (row.mappedKind !== "floor" && row.locationId === location)) &&
    matchesSearchTerms(terms, [row.assetName, memberDetails(row), hints.get(row.assetId) ?? null])) : members;
  const visible = matches.slice(0, overview ? 3 : limit);
  const remaining = matches.length - visible.length;

  return <>
    {controls && <div className="mt-3 space-y-1">
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="min-w-0 flex-1">
          <Input type="search" aria-label="Find system equipment" icon={<Search className="size-4" aria-hidden="true" />}
            className="min-h-11 scroll-mt-4 md:min-h-9"
            onFocus={event => {
              const input = event.currentTarget;
              // Keep room for the first result above the phone navigation.
              if (input.getBoundingClientRect().bottom > window.innerHeight - 240) input.scrollIntoView({ block: "start" });
            }}
            placeholder="Name, room, model or role" value={query}
            onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
        </div>
        {(places.size > 1 || location) && <div className="sm:w-56">
          <Select ariaLabel="Equipment location" value={location || "__all"}
            onValueChange={value => { setLocation(value === "__all" ? "" : value); setLimit(pageSize); }}
            options={[{ value: "__all", label: "All locations" },
              ...(location && !places.has(location) ? [{ value: location, label: "Location no longer listed" }] : []),
              ...[...places].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label }))]} />
        </div>}
      </div>
      <div className="flex min-h-9 items-center justify-between gap-2 text-xs text-ink-2">
        <span role="status">{matches.length ? `Showing ${visible.length} of ${matches.length}` : "No matching equipment"}</span>
        {filtering && <Button size="sm" variant="ghost" className="min-h-11 text-accent-text sm:min-h-8"
          onClick={() => { setQuery(""); setLocation(""); setLimit(pageSize); }}>Clear filters</Button>}
      </div>
    </div>}
    <ul className="mt-1 grid list-none gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
      {visible.map(member => {
        const unit = !overview && units.get(member.assetId);
        return <li key={member.assetId} className="flex min-w-0 items-center gap-1">
          <Link
            href={`/equipment/${member.assetId}`}
            prefetch={false}
            className="min-w-0 flex-1 rounded-md py-2 text-sm text-accent-text [overflow-wrap:anywhere] hover:bg-surface-2"
          >
            <span className="underline decoration-line-strong underline-offset-2">{member.assetName}</span>
            <span className="block text-xs leading-5 text-ink-3">{memberDetails(member)}</span>
          </Link>
          {unit && <Link href={unit.href as Route} prefetch={false} title={unit.label}
            aria-label={`${unit.label} for ${member.assetName}`}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-accent-text hover:bg-surface-2">
            <MapPin aria-hidden="true" className="size-4" />
            {unit.selection.kind === "equipment" ? "Locate" : "Room"}
          </Link>}
        </li>;
      })}
      {overview && remaining > 0 && (
        <li className="col-span-full">
          <Link href={`/equipment/systems?system=${encodeURIComponent(system.id)}`}
            className="inline-flex min-h-11 items-center text-sm text-accent-text hover:underline">
            Browse all {members.length} equipment records
          </Link>
        </li>
      )}
    </ul>
    {!overview && remaining > 0 && <Button size="sm" variant="secondary" className="mt-2 min-h-11 sm:min-h-9"
      onClick={() => setLimit(limit + pageSize)}>Show {Math.min(remaining, pageSize)} more {remaining === 1 ? "unit" : "units"}</Button>}
  </>;
}
