"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { InfraEndpointKind } from "@/db/schema/infrastructure";
import {
  ASSET_CATEGORY_LABEL,
  ENDPOINT_KIND_HELP,
  ENDPOINT_KIND_LABEL,
  ENDPOINT_KIND_ORDER,
  ENDPOINT_KIND_SHORT,
} from "@/features/projects/infraEndpoint";
import { ASSET_CATEGORIES, type EndpointWrite } from "@/features/projects/wire";
import type { SavedEndpoint } from "@/house/store/dataApi";
import type { AssetCategory } from "@/db/schema/assets";
import type { Vec3 } from "@/house/model/types";
import { useHouseStore, useShallow } from "../../hooks/useHouseStore";
import { displayNameForNode } from "@/house/model/labelPreferences";
import { searchEquipment, useEndpoints, type EquipmentHit } from "./useEndpoints";
import { Select } from "@/ui/Select";

type Attach = "none" | "existing" | "new";

const INPUT = "min-h-8 rounded-md border border-line px-2 text-xs";
const BUTTON =
  "min-h-8 rounded-md border border-line bg-surface px-2 text-xs font-medium text-ink hover:bg-surface-3 disabled:opacity-50";

export function EndpointPanel({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const { index, labelPreferences, selection } = useHouseStore(
    useShallow((s) => ({
      index: s.index,
      labelPreferences: s.labelPreferences,
      selection: s.selection,
    })),
  );
  const catalog = useEndpoints();

  const [open, setOpen] = useState(initiallyOpen);
  const [confirmRemoval, setConfirmRemoval] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<InfraEndpointKind>("terminal");
  const roomInScope = selection?.kind === "room" ? selection.id : "";
  const [chosenRoom, setChosenRoom] = useState(roomInScope);
  const [measured, setMeasured] = useState(false);
  const [xyz, setXyz] = useState<[string, string, string]>(["", "", ""]);
  const [attach, setAttach] = useState<Attach>("none");
  const [assetQuery, setAssetQuery] = useState("");
  const [assetLookup, setAssetLookup] = useState<
    { query: string; result: { hits: EquipmentHit[]; hasMore: boolean } | null } | null
  >(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [linkedAsset, setLinkedAsset] = useState<EquipmentHit | null>(null);
  const [newAssetName, setNewAssetName] = useState<string | null>(null);
  const [newAssetCategory, setNewAssetCategory] = useState<AssetCategory>("hvac");
  const requestId = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saved, setSaved] = useState<SavedEndpoint | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const query = assetQuery.trim();
  useEffect(() => {
    if (!open || attach !== "existing" || linkedAsset || query.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchEquipment(query, controller.signal).then(result => {
        if (!controller.signal.aborted) setAssetLookup({ query, result });
      }).catch(() => {
        if (!controller.signal.aborted) setAssetLookup({ query, result: null });
      });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, attach, linkedAsset, query, searchAttempt]);

  if (!index) return null;
  const selectedRoom = index.rooms.get(chosenRoom);
  const rooms = index.floorOrder.flatMap(floorId => {
    const floor = index.floors.get(floorId);
    if (!floor) return [];
    const floorName = displayNameForNode(floor.id, floor.name, labelPreferences);
    return (index.roomsByFloor.get(floorId) ?? []).map(room => ({
      value: room.id, label: `${displayNameForNode(room.id, room.name, labelPreferences)} · ${floorName}`,
    })).sort((a, b) => a.label.localeCompare(b.label));
  });
  const lookup = assetLookup?.query === query ? assetLookup : null;

  const reset = (): void => {
    requestId.current = null;
    setName("");
    setKind("terminal");
    setChosenRoom(roomInScope);
    setMeasured(false);
    setXyz(["", "", ""]);
    setAttach("none");
    setAssetQuery("");
    setAssetLookup(null);
    setLinkedAsset(null);
    setNewAssetName(null);
    setNewAssetCategory("hvac");
    setFormError(null);
    setSaveFailed(false);
  };

  const submit = async (): Promise<void> => {
    if (saving) return;
    setFormError(null);
    setSaveFailed(false);
    setSaved(null);
    if (!name.trim()) {
      setFormError("Give the endpoint a name.");
      return;
    }
    let position: Vec3 | null = null;
    if (measured) {
      const [x, y, z] = xyz;
      if (xyz.some(value => !value.trim() || !Number.isFinite(Number(value)))) {
        setFormError("Enter all three measured coordinates in metres, or turn off measured coordinates.");
        return;
      }
      position = [Number(x), Number(y), Number(z)];
    } else if (!selectedRoom) {
      setFormError("Choose a room or add measured coordinates.");
      return;
    }
    const write: EndpointWrite = {
      name: name.trim(), kind, modelNodeId: selectedRoom?.id ?? null, position,
    };
    if (attach === "existing") {
      if (!linkedAsset) {
        setFormError("Pick the unit to link, or choose “no equipment”.");
        return;
      }
      write.assetId = linkedAsset.assetId;
    }
    if (attach === "new") {
      write.newAsset = { name: newAssetName?.trim() || name.trim(), category: newAssetCategory };
    }

    requestId.current ??= crypto.randomUUID();
    write.requestId = requestId.current;
    setSaving(true);
    const stored = await catalog.save(write);
    setSaving(false);
    if (!stored) {
      setSaveFailed(true);
      return;
    }
    setSaved(stored);
    reset();
    setOpen(false);
  };

  const remove = async (id: string) => {
    if (removingId !== null) return;
    setRemovingId(id);
    setConfirmRemoval(null);
    try {
      await catalog.remove(id);
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <section className="flex flex-col gap-2 border-t border-line pt-3">
      <header className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-ink-3">
          Inlets, outlets and shutoffs
        </h3>
        {!open && <button type="button" className={BUTTON} onClick={() => { reset(); setSaved(null); setOpen(true); }}>Add endpoint</button>}
      </header>

      {saved ? (
        <p role="status" className="rounded-md border border-ok/45 bg-ok-soft p-2 text-[11px] text-ink">
          {saved.sessionOnly ? `“${saved.name}” is available in this tab until you reload. The server could not store it.` : `Saved “${saved.name}”.`}
          {saved.assetId && <>{" "}
            <Link href={`/equipment/${encodeURIComponent(saved.assetId)}`} scroll={false} className="underline">Open unit</Link>
            {" · "}<Link href={`/tasks/new?equipment=${encodeURIComponent(saved.assetId)}`} scroll={false} className="underline">Add work for this unit</Link>
          </>}
        </p>
      ) : null}

      {open ? (
        <form aria-label="New endpoint" onSubmit={event => { event.preventDefault(); void submit(); }}
          onChange={() => { if (formError) setFormError(null); }}>
          <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3 rounded-md border border-line bg-surface-2 p-3">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-ink-2">Name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Kitchen extract vent"
                maxLength={200}
                className={INPUT}
              />
            </label>

            <label className="flex flex-col gap-1 text-xs">
              <span className="text-ink-2">What it is</span>
              <Select
                selectSize="sm"
                ariaLabel="What it is"
                value={kind}
                onValueChange={(value) => setKind(value as InfraEndpointKind)}
                options={ENDPOINT_KIND_ORDER.map((value) => ({
                  value,
                  label: ENDPOINT_KIND_LABEL[value],
                }))}
              />
              <span className="text-[11px] text-ink-2">{ENDPOINT_KIND_HELP[kind]}</span>
            </label>

            <fieldset className="flex flex-col gap-1">
              <legend className="text-xs text-ink-2">Where it is</legend>
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-ink-2">Room</span>
                <Select selectSize="sm" ariaLabel="Room" value={selectedRoom?.id ?? ""} onValueChange={setChosenRoom}
                  options={[{ value: "", label: "Choose a room" }, ...rooms]} />
              </label>
              <label className="flex min-h-9 items-center gap-2 text-xs">
                <input type="checkbox" checked={measured} onChange={event => setMeasured(event.target.checked)} />
                Add measured coordinates
              </label>
              {measured && <>
                <p className="text-[11px] text-ink-2">Use physical site coordinates in metres. A room is optional with a measured position.</p>
                <div className="grid grid-cols-3 gap-2">
                  {(["X", "Y", "Z"] as const).map((axis, i) => (
                    <label key={axis} className="flex min-w-0 flex-col gap-1 text-xs">
                      {axis} (m)
                      <input type="number" step="any" inputMode="decimal" value={xyz[i]} onChange={event => {
                        const next: [string, string, string] = [...xyz];
                        next[i] = event.target.value;
                        setXyz(next);
                      }} className={`${INPUT} min-w-0`} />
                    </label>
                  ))}
                </div>
              </>}
            </fieldset>

            <fieldset className="flex flex-col gap-1">
              <legend className="text-xs text-ink-2">Equipment (optional)</legend>
              <Select
                selectSize="sm"
                ariaLabel="Equipment"
                value={attach}
                onValueChange={(value) => setAttach(value as Attach)}
                options={[
                  { value: "none", label: "No equipment" },
                  { value: "new", label: "Create a unit for it" },
                  { value: "existing", label: "Link a unit that already exists" },
                ]}
              />
              {attach !== "none" && <p className="text-[11px] text-ink-2">Link a unit to schedule maintenance for this endpoint.</p>}

              {attach === "new" ? (
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1 text-[11px]">
                    <span className="text-ink-3">Unit name</span>
                    <input
                      value={newAssetName ?? name}
                      onChange={(e) => setNewAssetName(e.target.value)}
                      placeholder={name.trim() || "Kitchen extract vent"}
                      maxLength={200}
                      className={INPUT}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[11px]">
                    <span className="text-ink-3">Category</span>
                    <Select
                      selectSize="sm"
                      ariaLabel="Category"
                      value={newAssetCategory}
                      onValueChange={(value) => setNewAssetCategory(value as AssetCategory)}
                      options={ASSET_CATEGORIES.map((value) => ({
                        value,
                        label: ASSET_CATEGORY_LABEL[value],
                      }))}
                    />
                  </label>
                </div>
              ) : null}

              {attach === "existing" ? (
                <div className="flex flex-col gap-1">
                  <input
                    value={assetQuery}
                    onChange={(e) => {
                      const next = e.target.value;
                      setAssetQuery(next);
                      if (next.trim() !== query) {
                        setAssetLookup(null);
                        setLinkedAsset(null);
                      }
                    }}
                    placeholder="Search equipment by name or model"
                    className={INPUT}
                    aria-label="Search equipment"
                  />
                  {linkedAsset ? (
                    <p className="text-[11px] text-ink-2">
                      Linking <strong>{linkedAsset.label}</strong>.
                    </p>
                  ) : query.length < 2 ? (
                    <p className="text-[11px] text-ink-3">Type at least two characters.</p>
                  ) : !lookup ? (
                    <p role="status" className="text-[11px] text-ink-3">Searching equipment…</p>
                  ) : lookup.result ? (
                    <>
                      <ul className="flex flex-col gap-1">
                        {lookup.result.hits.map((hit) => (
                          <li key={hit.assetId}>
                            <button
                              type="button"
                              onClick={() => setLinkedAsset(hit)}
                              className="text-left text-[11px] text-ink-2 underline"
                            >
                              {hit.label}
                              {hit.secondary ? ` — ${hit.secondary}` : ""}
                            </button>
                          </li>
                        ))}
                      </ul>
                      {lookup.result.hits.length === 0 ? (
                        <p className="text-[11px] text-ink-3">Nothing matched.</p>
                      ) : null}
                      {lookup.result.hasMore ? (
                        <p className="text-[11px] text-ink-3">
                          More matched than are shown — narrow the search.
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <div role="alert" className="flex items-center gap-2 text-xs text-ink-2">
                      Equipment search could not be loaded.
                      <button type="button" className={BUTTON} onClick={() => {
                        setAssetLookup(null);
                        setSearchAttempt(attempt => attempt + 1);
                      }}>Retry search</button>
                    </div>
                  )}
                </div>
              ) : null}
            </fieldset>

            {(formError || saveFailed) && <p role="alert" className="text-xs text-overdue">
              {formError ?? catalog.error ?? "Could not save this endpoint. Try again."}
            </p>}
            <div className="flex gap-2">
              <button type="submit" disabled={saving} className={BUTTON}>
                {saving ? "Saving…" : "Save endpoint"}
              </button>
              <button
                type="button"
                onClick={() => {
                  reset();
                  setOpen(false);
                }}
                className={BUTTON}
              >
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      ) : null}

      {catalog.endpoints.length === 0 ? (
        <p className="text-[11px] text-ink-3">
          {catalog.loading ? "Loading endpoints…" : !catalog.error && "None recorded."}
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {catalog.endpoints.map((e) => (
            <li key={e.id} className="flex items-baseline justify-between gap-2 text-xs">
              <span className="min-w-0">
                <span className="text-ink">{e.name}</span>{" "}
                <span className="text-ink-3">
                  · {ENDPOINT_KIND_SHORT[e.kind]}
                  {e.assetId ? " · equipment linked" : ""}
                  {e.position === null ? " · room only" : ""}
                </span>
              </span>
              <span className="flex shrink-0 gap-2">
                {e.assetId ? (
                  <Link
                    href={`/equipment/${encodeURIComponent(e.assetId)}`} scroll={false}
                    className="text-[11px] text-ink-2 underline"
                  >
                    Open unit
                  </Link>
                ) : null}
                {confirmRemoval === e.id ? (
                  <span className="flex max-w-48 flex-wrap gap-1">
                    <span>Remove {e.name}? Its runs will lose this endpoint link.</span>
                    <button type="button" className={BUTTON} onClick={() => setConfirmRemoval(null)}>Keep endpoint</button>
                    <button type="button" className={BUTTON} onClick={() => void remove(e.id)}>Remove endpoint</button>
                  </span>
                ) : (
                  <button type="button" disabled={removingId !== null}
                    aria-label={`${removingId === e.id ? "Removing" : "Remove"} ${e.name}`}
                    onClick={() => setConfirmRemoval(e.id)} className="text-[11px] text-ink-2 underline">
                    {removingId === e.id ? "Removing…" : "Remove"}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {catalog.error && !saveFailed ? (
        <div role="alert" className="flex items-center gap-2 text-[11px] text-overdue">
          {catalog.error}
          {catalog.loadError && <button type="button" className={BUTTON} onClick={catalog.retry}>Retry endpoints</button>}
        </div>
      ) : null}
    </section>
  );
}
