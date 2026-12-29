"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, MapPin } from "lucide-react";
import { confirmAreaRooms } from "@/server/actions/ha/mappings";
import type { areaMatchOptions } from "@/server/queries/ha/adoptionRooms";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import { Button, Dialog, Input, Select } from "@/ui";
import { canPlaceTogether } from "./adoptionGroups";
import type { BrowserFloor } from "./RegistryBrowser";
import type { ImportTarget } from "./importTargets";

export type AreaMatches = ReturnType<typeof areaMatchOptions>;
type Room = AreaMatches["rooms"][number];
type Props = {
  accountId: string;
  assets: readonly ImportTarget[];
  groups: readonly BrowserFloor[];
  options: AreaMatches;
  onSaved: (ids: string[], bound: ReadonlyMap<string, string>) => void;
};

function candidates({ groups, options, assets }: Pick<Props, "groups" | "options" | "assets">) {
  const sources = new Map(groups.flatMap(floor => floor.areas.map(area => [area.areaId, area] as const)));
  const units = new Map(assets.map(unit => [unit.value, unit]));
  return options.areas.flatMap(area => {
    const source = sources.get(area.haId);
    if (!source) return [];
    const devices = source.devices.filter(canPlaceTogether);
    if (!devices.length) return [];
    const owners = new Set(source.devices.flatMap(device =>
      device.owners.filter(owner => owner.wholeDevice).map(owner => owner.id)));
    const evidence = [...owners].flatMap(id => {
      const row = units.get(id);
      return row?.roomId && !row.missingCount ? [row.roomId] : [];
    });
    const roomIds = new Set(evidence);
    const suggested = roomIds.size === 1 ? options.rooms.find(room => roomIds.has(room.value)) : undefined;
    const evidenceHint = suggested ? `${evidence.length} linked ${evidence.length === 1 ? "unit" : "units"} in ${suggested.label} · ${suggested.hint}`
      : roomIds.size > 1 ? `Linked units span ${roomIds.size} rooms` : undefined;
    return [{ ...area, size: devices.length, suggested, evidenceHint,
      detail: [area.hint, devices.slice(0, 2).map(device => device.nameByUser ?? device.name).filter(Boolean).join(", "),
        devices.length > 2 && `+${devices.length - 2}`].filter(Boolean).join(" · ") }];
  }).sort((a, b) => b.size - a.size || a.label.localeCompare(b.label));
}

type Draft = { areas: ReturnType<typeof candidates>; rooms: Room[]; accountId: string };
const touch = "min-h-11 sm:min-h-9";

export function AreaMatching({ groups, assets, options, accountId, onSaved }: Props) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>();
  const [choices, setChoices] = useState<Map<string, Room>>(new Map());
  const [query, setQuery] = useState("");
  const [review, setReview] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const areas = useMemo(() => candidates({ groups, options, assets }), [groups, options, assets]);
  const save = useAction(confirmAreaRooms, {
    showErrorToast: false,
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages: {
      account_changed: "Return to the account that opened this review.",
      mapping_changed: "An area or its match changed. Close and refresh before continuing.",
      mapping_location_changed: "A room changed. Close and refresh to check the choices.",
      mapping_location_taken: "Another area already uses that room. Choose a different room or refresh.",
    },
    onSuccess: () => {
      setDraft(undefined);
      onSaved([...choices.keys()], new Map([...choices].map(([id, room]) => [id, room.value])));
    },
  });
  if (!draft && (!areas.length || !options.rooms.length)) return null;
  const terms = searchTerms(query);
  const displayed = draft?.areas.filter(area => review ? choices.has(area.haId)
    : matchesSearchTerms(terms, [area.label, area.detail, area.evidenceHint ?? null])) ?? [];
  const outside = choices.size - displayed.filter(area => choices.has(area.haId)).length;
  const used = new Set([...choices.values()].map(row => row.value));
  const locked = save.pending || save.unconfirmed;

  function choose(id: string, room?: Room) {
    if (locked) return;
    if (save.error) save.reset();
    const next = new Map(choices);
    if (room) next.set(id, room);
    else next.delete(id);
    setChoices(next);
  }
  function close() {
    if (save.pending) return;
    if (save.unconfirmed && !window.confirm("The matches may have been saved. Leave without confirming?")) return;
    if (save.error) router.refresh();
    setDraft(undefined);
  }
  function submit() {
    if (!draft || save.pending || !choices.size) return;
    const matches = draft.areas.flatMap(({ haId, sourceKey, decisionKey }) => {
      const room = choices.get(haId);
      return room ? [{ haId, sourceKey, decisionKey, locationId: room.value, locationKey: room.reviewKey }] : [];
    });
    save.run({ accountId: draft.accountId, matches });
  }

  const amount = choices.size;
  const summary = amount === 1 ? "1 match" : `${amount} matches`;
  const count = displayed.reduce((total, area) => total + area.size, 0);
  return <>
    <button type="button" className="flex min-h-11 w-full items-center gap-2 rounded-md py-2 text-left text-sm hover:underline"
      ref={trigger} aria-haspopup="dialog" onClick={() => {
        save.reset();
        setChoices(new Map());
        setQuery("");
        setReview(false);
        setDraft({ rooms: options.rooms, areas, accountId });
      }}>
      <MapPin aria-hidden="true" className="size-4 shrink-0 text-accent-text" />
      <span className="flex-1 font-medium text-accent-text">Match rooms for future imports</span>
      <span className="text-xs text-ink-2">{areas.length} {areas.length === 1 ? "area" : "areas"}</span>
      <ArrowRight aria-hidden="true" className="size-4 shrink-0 text-accent-text" />
    </button>
    {draft && <Dialog open title={review ? "Review room matches" : "Match rooms for future imports"}
      description={review
        ? "These matches set rooms for future imports and room scenes in Virtual Home. Existing equipment stays where it is. Nothing changes in Home Assistant."
        : "Choose the room for each Home Assistant area. Skip any you’re unsure of. To place devices just once, use Choose room instead."}
      onOpenChange={open => { if (!open) close(); }} returnFocusRef={trigger} size="lg"
      footer={<>
        {save.error && <p role="alert" className="w-full text-sm text-overdue">{save.error}</p>}
        {!locked && <Button className={touch} variant="ghost" onClick={() => review ? setReview(false) : close()}>
          {review ? "Change matches" : "Cancel"}
        </Button>}
        <Button className={touch} variant="primary" loading={save.pending} disabled={!amount}
          onClick={() => review ? submit() : setReview(true)}>
          {save.unconfirmed ? "Confirm matches" : review ? `Save ${summary}` : amount ? `Review ${summary}` : "Review matches"}
        </Button>
      </>}>
      <div className="space-y-2" key={review ? "review" : "choose"}>
        {!review && draft.areas.length > 6 && <Input type="search" aria-label="Find an area or device"
          placeholder="Search areas and examples…" value={query} onChange={event => setQuery(event.target.value)} />}
        <p role="status" className="text-sm text-ink-2">{review
          ? `${count} ${count === 1 ? "device" : "devices"} to check again for duplicates after saving`
          : [!displayed.length ? "No areas found" : null, outside ? `${outside} selected outside this search` : null,
            amount === 50 ? "50 selected · Limit reached" : null].filter(Boolean).join(" · ")}</p>
        <ul className="divide-y divide-line">
          {displayed.map(area => {
            const room = choices.get(area.haId);
            const limit = amount >= 50 && !room;
            const label = [area.label, area.hint].filter(Boolean).join(" · ");
            const suggested = area.suggested;
            return <li key={area.haId} className="grid items-center gap-x-4 gap-y-1 py-3 text-sm [overflow-wrap:anywhere] sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
              <div>
                <p className="font-semibold">{area.label} <span className="font-normal text-ink-2">· {area.size} {area.size === 1 ? "device" : "devices"}</span></p>
                <p className="text-xs leading-5 text-ink-2">{area.detail}</p>
                {area.evidenceHint && <p className="text-xs leading-5 text-ink-2">{area.evidenceHint}</p>}
              </div>
              {review ? <div className="flex items-center gap-2 text-sm text-accent-text">
                <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
                <span className="font-medium">{room?.label}<span className="block text-xs text-ink-2">{room?.hint}</span></span>
              </div> : <div className="min-w-0">
                <Select ariaLabel={`Room for ${label}`} disabled={limit}
                  value={room?.value ?? ""} options={[{ value: "", label: "Skip for now" }, ...draft.rooms.map(row => ({
                    ...row, disabled: room?.value !== row.value && used.has(row.value),
                  }))]} onValueChange={value => choose(area.haId, draft.rooms.find(row => row.value === value))} />
                {room?.hint && <p className="pt-1 text-xs text-ink-2">{room.hint}</p>}
                {!limit && !room && suggested && !used.has(suggested.value) &&
                  <Button size="sm" className={touch + " max-w-full"} variant="ghost"
                    aria-label={`Use ${suggested.label} for ${label}`} onClick={() => choose(area.haId, suggested)}>
                    <span className="truncate">Use {suggested.label}</span>
                  </Button>}
              </div>}
            </li>;
          })}
        </ul>
      </div>
    </Dialog>}
  </>;
}
