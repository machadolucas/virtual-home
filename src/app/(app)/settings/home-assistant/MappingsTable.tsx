"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Check, RefreshCw, X } from "lucide-react";
import { Badge, Button, Select } from "@/ui";
import {
  BUCKET_BLURB,
  BUCKET_LABEL,
  groupMappings,
  matchReasonText,
  type MappingLocation,
  type ReviewedMappingRow,
} from "@/features/settings/mapping";
import { useAction } from "@/features/settings/actionClient";
import {
  decideLocationMapping,
  refreshMappingSuggestions,
} from "@/server/actions/ha/mappings";

/**
 * HA area/floor -> app location, decided by a person.
 *
 * A confirmed mapping decides where equipment imported from that area lands and how the 3D view
 * groups rooms, so nothing here is automatic (§7.3). A rejection is a real decision too: it is
 * what stops the name matcher proposing the same pairing on every sync.
 */
export function MappingsTable({
  rows,
  locations,
  accountId,
}: {
  rows: readonly ReviewedMappingRow[];
  locations: readonly MappingLocation[];
  accountId: string;
}) {
  const groups = groupMappings(rows);
  const occupied = new Map(rows.flatMap(row =>
    row.haKind === "area" && row.locationId && row.source === "confirmed" ? [[row.locationId, row] as const] : []));

  if (rows.length === 0) {
    return (
      <p className="max-w-prose text-sm leading-6 text-ink-2">
        The registry cache holds no Home Assistant areas or floors, so there is nothing to map yet.
        That usually means the worker has not synced — the connection block above says whether it
        is running.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <RefreshButton />
      {groups.map((group) => (
        <div key={group.bucket} className="flex flex-col gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
              {BUCKET_LABEL[group.bucket]}
              <Badge tone="neutral" size="sm">
                {group.rows.length}
              </Badge>
            </h3>
            <p className="max-w-prose text-xs leading-5 text-ink-3">
              {BUCKET_BLURB[group.bucket]}
            </p>
          </div>
          <ul className="flex list-none flex-col divide-y divide-line rounded-md border border-line">
            {group.rows.map((row) => (
              <MappingRowView key={JSON.stringify([accountId, row.sourceKey, row.decisionKey])}
                row={row} locations={locations} accountId={accountId} occupied={occupied} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function RefreshButton() {
  const router = useRouter();
  const call = useAction(refreshMappingSuggestions, {
    successTitle: "Suggestions refreshed",
    successDescription: (data) =>
      data.added > 0
        ? `${data.added} new suggestion(s) from exact name matches.`
        : data.locationCount === 0
          ? // Not "no matches were found" — with no rooms recorded, the matcher has nothing to
            // match against and never compares a name at all.
            "There are no rooms in this app yet, so there was nothing to match Home Assistant's areas against. Add rooms first."
          : "No new exact name matches were found.",
    onSuccess: () => router.refresh(),
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        size="sm"
        loading={call.pending}
        icon={<RefreshCw aria-hidden="true" />}
        onClick={() => call.run({})}
      >
        Look for name matches
      </Button>
      <span className="text-xs text-ink-3">
        Only exact matches, and only for pairings nobody has decided about — it cannot overwrite a
        confirmation or resurrect a rejection.
      </span>
      {call.error === null ? null : (
        <p role="alert" className="w-full text-sm font-medium text-overdue">
          {call.error}
        </p>
      )}
    </div>
  );
}

function MappingRowView({ row, locations, accountId, occupied }: {
  row: ReviewedMappingRow;
  locations: readonly MappingLocation[];
  accountId: string;
  occupied: ReadonlyMap<string, ReviewedMappingRow>;
}) {
  const router = useRouter();
  const floor = row.haKind === "floor";
  const decided = row.source === "confirmed" || row.source === "rejected";
  const current = locations.find(item => item.value === row.locationId);
  const [editing, setEditing] = useState(!decided);
  const [choice, setChoice] = useState(current);
  const call = useAction(decideLocationMapping, {
    showErrorToast: false,
    successTitle: "Room matches updated",
    messages: {
      account_changed: "The account changed. Check the latest matches before continuing.",
      mapping_changed: "This match changed. Refresh to see the current decision.",
      mapping_location_changed: "This location changed. Refresh and choose again.",
      mapping_location_kind: "Choose a floor for a floor or a room or zone for an area.",
      mapping_location_taken: "Another area already uses that location. Refresh to check the match.",
    },
    onSuccess: () => { setEditing(false); router.refresh(); },
  });
  const eligible = (item: MappingLocation) => floor ? item.kind === "floor" : item.kind === "room" || item.kind === "zone";
  const taken = !floor && choice ? occupied.get(choice.value) : undefined;
  const other = taken && taken.haId !== row.haId ? taken : null;
  const inactive = !!row.haFloorId && row.haFloorName === null;
  const compatible = choice && eligible(choice);
  const unchanged = current && choice?.value === current.value;
  const locked = call.pending || !!call.error;

  function decide(decision: "confirm" | "reject" | "clear") {
    const target = decision === "clear" ? undefined : choice;
    if (locked || inactive || (decision !== "clear" && !target)) return;
    call.run({
      haKind: row.haKind, haId: row.haId, decision, locationId: target?.value,
      review: { accountId, sourceKey: row.sourceKey, decisionKey: row.decisionKey, locationKey: target?.reviewKey ?? null },
    });
  }

  return (
    <li className="min-w-0 space-y-2 px-3 py-2 [overflow-wrap:anywhere]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-sm font-semibold text-ink">{row.haName}</span>
          <span className="text-xs text-ink-2">{floor ? "HA floor" : [
            row.haFloorName, `${row.deviceCount} ${row.deviceCount === 1 ? "device" : "devices"}`,
          ].filter(Boolean).join(" · ")}</span>
          {current && (decided || !editing) && <span className="text-xs text-ink-2">
            {row.source === "rejected" ? "Rejected" : "→"} <strong>{current.label}</strong> · {current.hint}
          </span>}
        </div>
        {decided && !inactive && <Button variant="ghost" size="sm" className="min-h-11 shrink-0 text-accent-text sm:min-h-9"
          disabled={call.pending} aria-expanded={editing}
          aria-label={`${editing ? "Cancel change to" : "Change"} the mapping for ${row.haName}`}
          onClick={() => { setChoice(current); call.reset(); setEditing(!editing); }}>
          {editing ? "Cancel" : "Change"}
        </Button>}
      </div>
      {inactive && <p className="text-sm text-ink-2">The Home Assistant floor is unavailable. Check it before changing this area.</p>}
      {editing && !inactive && <>
        {row.matchReason && <p className="text-xs text-ink-2">{matchReasonText(row)}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 basis-full sm:min-w-48 sm:flex-1">
            <Select ariaLabel={`Location for ${row.haName}`} value={compatible ? choice.value : ""}
              disabled={locked} selectSize="sm" className="min-h-11 sm:min-h-9"
              onValueChange={value => setChoice(locations.find(item => item.value === value))}
              placeholder={floor ? "Choose a floor" : "Choose a room or zone"}
              options={locations.filter(eligible).map(item => ({ value: item.value, label: `${item.label} · ${item.hint}` }))} />
          </div>
          <Button size="sm" variant="primary" className="min-h-11 sm:min-h-9"
            disabled={locked || !compatible || !!other || (unchanged && row.source === "confirmed")}
            icon={<Check aria-hidden="true" />} aria-label={`Confirm the mapping for ${row.haName}`}
            onClick={() => decide("confirm")}>Confirm</Button>
          {(choice || row.source === "suggested") && <Button size="sm" variant="secondary" className="min-h-11 sm:min-h-9"
            disabled={locked || !choice || (unchanged && row.source === "rejected")}
            icon={<X aria-hidden="true" />} aria-label={`Reject the mapping for ${row.haName}`}
            onClick={() => decide("reject")}>Reject</Button>}
          {row.id && <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-9"
            disabled={locked} aria-label={`Start over on the mapping for ${row.haName}`}
            onClick={() => decide("clear")}>Start over</Button>}
        </div>
        {choice && !compatible && <p className="text-sm text-ink-2">The existing choice of {choice.label} is unavailable for this type of match.</p>}
        {other && <p className="text-sm text-ink-2">Already matched to {other.haName}. Change that match first or choose another location.</p>}
        {call.error && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm font-medium text-overdue">{call.error}</p>
          <Button variant="secondary" size="sm" className="min-h-11 sm:min-h-9"
            onClick={() => { setChoice(current); call.reset(); router.refresh(); }}>Refresh matches</Button>
        </div>}
      </>}
    </li>
  );
}
