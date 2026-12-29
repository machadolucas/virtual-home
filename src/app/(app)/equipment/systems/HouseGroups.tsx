import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { systemSymbolGroups, matchesSymbol, routeEquipmentShortlist } from "@/features/assets/houseSymbols";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { equipmentRooms } from "@/features/assets/coverageRooms";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { SystemRow } from "@/server/queries/assets/systems";
import { cn, focusRingInset } from "@/ui";
import { AddToSystemDialog, type SystemReview } from "../AddToSystemDialog";
import { SystemPicker, type PickerOption } from "./SystemPicker";
import { showSavedSystem } from "./SystemSaveGuard";

type Group = { value: string; name: string; rows: HouseGroupCandidate[] };
type Places = { assets?: PickerOption[]; locations?: PickerOption[] };
type Draft = Group & Places & {
  accountId: string; systems: SystemReview["systems"]; destinationId?: string; reviewAll: boolean;
};

function groupName(label: string) {
  const name = label.replace(/^All /, "");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function GroupDialog({ draft, opener, close }: {
  draft: Draft;
  opener: React.RefObject<HTMLElement | null>;
  close: () => void;
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>(() => draft.reviewAll ? draft.rows.map(row => row.id) : []);
  const rooms = useMemo(() => draft.assets && draft.locations
    ? equipmentRooms({ memberAssetIds: selected, locationIds: [] }, draft.assets, draft.locations)
    : undefined, [draft, selected]);
  const options = useMemo(() => draft.rows.map(row => ({
    value: row.id,
    label: row.name,
    hint: [row.locationPath, SYMBOL_LABEL[row.houseSymbol], row.reference].filter(Boolean).join(" · "),
  })), [draft.rows]);
  const ids = new Set(selected);
  const chosen = draft.rows.filter(row => ids.has(row.id));
  const kind = draft.value === "lights" ? "electrical" : draft.value === "network" ? "networking"
    : draft.value === "water" ? "water" : draft.value === "heat" ? "heating"
    : draft.value === "ventilation" ? "ventilation" : "other";
  const capacity = SYSTEM_MEMBER_LIMIT - (draft.systems.find(row => row.id === draft.destinationId)?.memberAssetIds.length ?? 0);

  return (
    <AddToSystemDialog
      returnFocusRef={opener}
      review={{
        accountId: draft.accountId,
        systems: draft.systems,
        rows: chosen.map(row => ({ ...row, hidden: false })),
        expectedHouseGroup: {
          accountId: draft.accountId,
          group: draft.value,
          rows: chosen.map(row => ({ assetId: row.id, reviewHash: row.reviewHash })),
        },
      }}
      picker={{
        name: draft.name,
        reviewAll: draft.reviewAll,
        rooms,
        destinationId: draft.destinationId,
        kind,
        onRefresh: () => { close(); router.refresh(); },
        content: <SystemPicker label="Find equipment" placeholder="Name, room, model or symbol"
          options={options} selected={selected} onChange={setSelected} limit={capacity} />,
      }}
      onCancel={close}
      onSaved={({ systemId }) => {
        close();
        if (draft.destinationId === systemId) router.refresh();
        else showSavedSystem(router, systemId);
      }}
    />
  );
}

/** Only explicit House symbols suggest a group. Keep the reviewed candidates stable across refreshes. */
export function HouseGroups({ accountId, candidates, systems, destination, assets, locations, firstSystem }: Places & {
  accountId: string;
  candidates: HouseGroupCandidate[];
  systems: SystemRow[];
  destination?: SystemRow;
  firstSystem?: boolean;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const pathname = usePathname();
  const followedGroupLink = useRef(false);
  useLayoutEffect(() => {
    if (destination || followedGroupLink.current || pathname !== "/equipment/systems" || !location.hash.startsWith("#house-group-")) return;
    const button = document.getElementById(location.hash.slice(1));
    const page = button?.closest<HTMLElement>("[data-page-scroll]");
    if (!button || !page) return;
    // Keep the shell fixed. Returning from a member record must restore its opener.
    followedGroupLink.current = true;
    button.focus({ preventScroll: true });
    const target = button.getBoundingClientRect();
    const view = page.getBoundingClientRect();
    if (target.top < view.top || target.bottom > view.bottom) page.scrollTop += target.top - view.top - 96;
  }, [destination, pathname]);
  const groups = useMemo(() => systemSymbolGroups.map(({ value, label }) => ({
    value, name: groupName(label), rows: candidates.filter(row => matchesSymbol(value, row.houseSymbol)),
  })).filter(group => group.rows.length).sort((a, b) => b.rows.length - a.rows.length), [candidates]);
  if (!draft && (!groups.length || (destination &&
      (destination.status !== "active" || destination.members.length >= SYSTEM_MEMBER_LIMIT)))) return null;
  const total = groups.reduce((count, group) => count + group.rows.length, 0);
  const capacity = SYSTEM_MEMBER_LIMIT - (destination?.members.length ?? 0);
  const shortlist = destination ? routeEquipmentShortlist(destination.kind, candidates) : [];
  const first = shortlist[0];
  const suggested = first && shortlist.length <= capacity
    ? groups.find(group => matchesSymbol(group.value, first.houseSymbol)) : undefined;

  function open(button: HTMLElement, group: Group, reviewAll: boolean) {
    opener.current = button;
    setDraft({
      ...group, accountId, destinationId: destination?.id, reviewAll, assets, locations,
      systems: (destination ? [destination] : systems).filter(row => row.status === "active").map(({ id, name, kind, members }) => ({
        id, name, kind, memberAssetIds: members.map(member => member.assetId),
      })),
    });
  }

  const choices = (
    <>
      <p className="mt-1 text-xs leading-5 text-ink-2">
        {total} {total === 1 ? "unit" : "units"} {firstSystem
          ? "grouped by saved symbol. Open a group to choose equipment before saving."
          : "without an active system, grouped by saved symbol"}
      </p>
      <div className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2 xl:grid-cols-3">
        {groups.map(group => (
          <div key={group.value} className="flex min-w-0 items-center gap-1">
          <button type="button" aria-haspopup="dialog" id={destination ? undefined : `house-group-${group.value}`}
            className={cn("flex min-h-12 min-w-0 flex-1 scroll-mt-24 flex-col justify-center gap-1.5 rounded-md px-2 py-2 text-left hover:bg-surface-2 focus:bg-accent-soft target:bg-accent-soft",
              focusRingInset)}
            onClick={event => open(event.currentTarget, group, group.rows.length === 1)}>
            <span className="flex w-full items-center gap-1 text-sm font-medium">
              <span className="min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">{group.name}</span>
              <span className="vh-tnum text-accent-text">{group.rows.length}</span>
              <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
            </span>
            <span aria-hidden="true" className="h-1 w-full rounded-full bg-surface-3">
              <span className="block h-full min-w-1 rounded-full bg-accent"
                style={{ width: `${100 * group.rows.length / total}%` }} />
            </span>
          </button>
          {group.rows.length > 1 && group.rows.length <= capacity && (
            <button type="button" aria-haspopup="dialog" aria-label={`Review all ${group.rows.length} · ${group.name}`}
              onClick={event => open(event.currentTarget, group, true)}
              className={cn("min-h-11 shrink-0 rounded-md font-medium text-accent-text", focusRingInset,
                firstSystem ? "bg-accent-soft px-3 text-sm hover:underline" : "px-2 text-xs hover:bg-surface-2")}>
              Review all
            </button>
          )}
          </div>
        ))}
      </div>
    </>
  );
  return <>
    {destination ? (
      <div className="mt-2 flex flex-wrap items-start gap-x-4 text-sm">
        {suggested && (
          <button type="button" aria-haspopup="dialog"
            className={cn("min-h-11 rounded-md border border-line px-3 font-medium text-accent-text hover:bg-surface-2 sm:min-h-9",
              focusRingInset)}
            onClick={event => open(event.currentTarget, { ...suggested, rows: shortlist }, true)}>
            Review {shortlist.length} {destination.kind === "water"
              ? shortlist.length === 1 ? "water fixture" : "water fixtures"
              : `${destination.kind} ${shortlist.length === 1 ? "unit" : "units"}`} from House
          </button>
        )}
        <details className="min-w-0 open:w-full">
          <summary className="min-h-11 cursor-pointer py-3 font-medium text-accent-text sm:min-h-9 sm:py-2">
            Add equipment from House
          </summary>
          {choices}
        </details>
      </div>
    ) : (
      <section aria-label="Group equipment from House" className="rounded-lg border border-line bg-surface px-4 py-3">
        <h2 className="text-sm font-semibold">Group equipment from House</h2>
        {choices}
      </section>
    )}
    {draft && <GroupDialog draft={draft} opener={opener} close={() => setDraft(null)} />}
  </>;
}
