"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { SYSTEM_KINDS, SYSTEM_STATUSES, type SystemKind, type SystemStatus } from "@/db/schema";
import { Button, Dialog, Field, Input, Select, Tabs, TabsPanel, Textarea } from "@/ui";
import { SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { SYSTEM_LOCATION_LIMIT, SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { equipmentRooms, keepEquipmentRooms, systemRemovals } from "@/features/assets/coverageRooms";
import { useAction } from "@/features/settings/actionClient";
import { hasSystemDraft, showSavedSystem, SystemSaveGuard, systemSessionMessages } from "./SystemSaveGuard";
import { deleteSystem, upsertSystem } from "@/server/actions/assets/systems";
import { SystemPicker, type PickerOption } from "./SystemPicker";
import type { ModelGroup } from "@/server/queries/assets/modelGroups";
import { ModelFilter } from "../EquipmentFilters";
import { matchingSystems, NameReview, type ActiveSystem } from "./NameReview";
import { systemNameKey } from "@/features/assets/systemName";

interface SystemDraft {
  systemId?: string;
  expected?: { updatedAtMs: number; memberAssetIds: string[] };
  name: string;
  kind: SystemKind;
  status: SystemStatus;
  description: string;
  memberAssetIds: string[];
  locationIds: string[];
  coverageSources?: { assetId: string; locationId: string }[];
}

const emptySystem: SystemDraft = {
  name: "", kind: "other", status: "active", description: "",
  memberAssetIds: [], locationIds: [],
};

function selectionCounts(units: number, places: number, qualifier: "saved" | "new") {
  return [
    units && `${units} ${qualifier} ${units === 1 ? "unit" : "units"}`,
    places && `${places} ${qualifier} ${places === 1 ? "place" : "places"}`,
  ].filter(Boolean).join(" and ");
}

function sameSelection(a: string[], b: string[]) {
  if (a === b) return true;
  const ids = new Set(a);
  return a.length === b.length && b.every(id => ids.has(id));
}

function hasChanges(draft: SystemDraft, opened: SystemDraft) {
  return draft.name.trim() !== opened.name.trim() || draft.kind !== opened.kind || draft.status !== opened.status ||
    draft.description.trim() !== opened.description.trim() || !sameSelection(draft.memberAssetIds, opened.memberAssetIds) ||
    !sameSelection(draft.locationIds, opened.locationIds);
}

export function SystemDialog({
  initial = emptySystem, accountId, assets, locations, models, activeNames, displayName,
}: {
  initial?: SystemDraft;
  displayName?: string;
  activeNames: ActiveSystem[];
  accountId: string;
  models: ModelGroup[];
  assets: readonly PickerOption[];
  locations: readonly PickerOption[];
}) {
  const router = useRouter();
  const [state, setState] = useState<"closed" | "open" | "paused">("closed");
  const open = state === "open";
  const paused = state === "paused";
  const [draft, setDraft] = useState(initial);
  const [model, setModel] = useState("");
  const rooms = open ? equipmentRooms(draft, assets, locations) : null;
  const editing = initial.systemId !== undefined;
  const [tab, setTab] = useState(editing ? "members" : "details");
  const [snapshot, setSnapshot] = useState({ accountId, names: activeNames, initial });
  const editor = useRef<HTMLDivElement>(null);
  const removals = open && editing ? systemRemovals(snapshot.initial, draft) : null;
  const [separate, setSeparate] = useState(false);
  const checkName = open && draft.status === "active" && (!editing || snapshot.initial.status !== "active" ||
    systemNameKey(snapshot.initial.name) !== systemNameKey(draft.name));
  const matches = checkName ? matchingSystems(snapshot.names, draft.name, draft.systemId) : [];
  const needsReview = !!matches.length && !separate;
  const call = useAction(upsertSystem, {
    showErrorToast: false,
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    successTitle: editing ? "System saved" : undefined,
    messages: {
      ...systemSessionMessages,
      system_request_conflict: "The first save used different details. Close and reopen Systems to check the result.",
      system_changed: "This system changed. Your edits are still here. Cancel to discard them and see the latest version.",
      system_name_taken: "The systems using this name changed. Choose a different name or refresh and review again.",
      equipment_changed: "Equipment or its room changed. Cancel to discard your edits and review the current list.",
    },
    onSuccess: result => {
      setState("closed");
      if (editing) router.refresh();
      else showSavedSystem(router, result.systemId);
    },
  });

  const set = <K extends keyof SystemDraft>(key: K, value: SystemDraft[K]): void =>
    setDraft((current) => ({ ...current, [key]: value }));

  const protect = state !== "closed" && (call.unconfirmed || hasChanges(draft, snapshot.initial));

  function changeOpen(next: boolean) {
    if (call.pending) return;
    // Escape, the corner close button and the backdrop pause the current submission.
    // Reopening must keep both its original version and its confirmation key.
    if (next && !paused) {
      setDraft(initial);
      setSnapshot({ accountId, names: activeNames, initial });
      setSeparate(false);
      setTab(editing ? "members" : "details");
      setModel("");
      call.reset();
    }
    setState(next ? "open" : protect ? "paused" : "closed");
  }

  function discard() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    setState("closed");
    if (call.error) router.refresh();
  }

  return (
    <>
    <SystemSaveGuard active={protect} paused={paused} systemId={draft.systemId} />
    <Dialog
      open={open}
      onOpenChange={changeOpen}
      size="lg"
      trigger={
        <Button
          variant={editing ? "secondary" : "primary"}
          size="sm"
          className="min-h-11 md:min-h-8"
          aria-label={editing ? `${paused ? "Resume editing" : "Edit"} ${displayName ?? initial.name}` : undefined}
          icon={editing ? <Pencil aria-hidden="true" /> : <Plus aria-hidden="true" />}
        >
          {editing ? paused ? "Resume" : "Edit" : paused ? "Resume new system" : "New system"}
        </Button>
      }
      title={<span className="line-clamp-2 [overflow-wrap:anywhere]">{editing ? `Edit ${snapshot.initial.name === initial.name ? displayName ?? initial.name : snapshot.initial.name}` : "New system"}</span>}
      description={<span className="max-sm:sr-only">Group equipment and choose the places it serves.</span>}
      footer={
        <>
          {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
          {removals && (
            <div className="mr-auto flex min-w-0 flex-1 basis-64 items-center gap-2">
              <p aria-live="polite" aria-atomic="true" className="min-w-0 flex-1 text-xs leading-5 text-ink">
                Removing {selectionCounts(removals.units, removals.places, "saved")}.
                {!removals.restored && <> To undo, deselect {selectionCounts(removals.excessUnits, removals.excessPlaces, "new")} first.</>}
              </p>
              <Button variant="ghost" size="sm" className="min-h-11 shrink-0 text-accent-text md:min-h-8"
                aria-label="Undo removals" disabled={!removals.restored || call.pending || call.unconfirmed}
                onClick={() => {
                  if (!removals.restored || call.pending || call.unconfirmed) return;
                  setDraft({ ...draft, ...removals.restored });
                  editor.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
                }}>
                Undo
              </Button>
            </div>
          )}
          <Button variant="ghost" className="min-h-11 md:min-h-9" onClick={discard} disabled={call.pending}>
            Cancel
          </Button>
          {(!draft.name.trim() || needsReview) && tab !== "details" ? (
            <Button variant="primary" className="min-h-11 md:min-h-9" onClick={() => setTab("details")}>
              {needsReview ? "Review name" : "Name system"}
            </Button>
          ) : <Button
            variant="primary"
            className="min-h-11 md:min-h-9"
            loading={call.pending}
            disabled={!draft.name.trim() || needsReview || draft.memberAssetIds.length > SYSTEM_MEMBER_LIMIT ||
              draft.locationIds.length > SYSTEM_LOCATION_LIMIT}
            onClick={() => call.run({
              systemId: draft.systemId ?? null,
              expectedAccountId: snapshot.accountId,
              expected: draft.expected && { ...draft.expected, locationIds: snapshot.initial.locationIds },
              ...(checkName && { reviewedActiveNames: matches.map(row => row.id) }),
              idempotencyKey: call.idempotencyKey,
              name: draft.name,
              kind: draft.kind,
              status: draft.status,
              description: draft.description,
              members: draft.memberAssetIds.map((assetId) => ({ assetId })),
              locationIds: draft.locationIds,
              coverageSources: draft.coverageSources?.length ? draft.coverageSources : undefined,
            })}
          >
            {call.unconfirmed ? "Confirm save" : editing ? "Save" : "Create system"}
          </Button>}
        </>
      }
    >
      <div ref={editor} className="flex flex-col gap-3" inert={call.pending || call.unconfirmed}>
        <Tabs
          key={`selection-${open}`}
          ariaLabel="System settings"
          value={tab}
          onValueChange={setTab}
          className="max-sm:[&_[role=tab]]:gap-1 max-sm:[&_[role=tab]]:px-1.5"
          items={[
            { value: "details", label: "Details" },
            { value: "members", label: "Equipment", count: draft.memberAssetIds.length },
            { value: "places", label: "Coverage", count: draft.locationIds.length },
          ]}
        >
          <TabsPanel value="details" className="space-y-3 pt-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Name" required className="sm:col-span-2">
                {({ id }) => (
                  <Input id={id} value={draft.name} maxLength={200} autoFocus={!draft.name.trim()}
                    onChange={(event) => { setSeparate(false); set("name", event.target.value); }} />
                )}
              </Field>
              <Field label="Kind">
                {({ id }) => (
                  <Select id={id} value={draft.kind}
                    onValueChange={(value) => set("kind", value as SystemKind)}
                    options={SYSTEM_KINDS.map((kind) => ({ value: kind, label: SYSTEM_KIND_LABEL[kind] }))}
                  />
                )}
              </Field>
            </div>
            <NameReview matches={matches} keepSeparate={separate} onKeepSeparate={setSeparate} />
            <div className="grid items-start gap-3 sm:grid-cols-3">
              <Field label="Status">
                {({ id }) => (
                  <Select id={id} value={draft.status}
                    onValueChange={(value) => { setSeparate(false); set("status", value as SystemStatus); }}
                    options={SYSTEM_STATUSES.map((status) => ({ value: status, label: SYSTEM_STATUS_LABEL[status] }))}
                  />
                )}
              </Field>
              <Field label="Description" className="sm:col-span-2">
                {({ id }) => (
                  <Textarea id={id} rows={2} maxLength={2000} value={draft.description}
                    onChange={(event) => set("description", event.target.value)} />
                )}
              </Field>
            </div>
          </TabsPanel>
          <TabsPanel value="members" forceMount className="pt-3 data-[state=inactive]:hidden">
            {assets.length ? (
              <SystemPicker label="Find equipment" placeholder="Name, room, model or category"
                options={assets} selected={draft.memberAssetIds} limit={SYSTEM_MEMBER_LIMIT}
                scope={open && (models.length || model) ? {
                  controls: <ModelFilter models={models} value={model} onChange={setModel} />,
                  ids: new Set(model ? models.find(row => row.value === model)?.assetIds ?? [] : assets.map(item => item.value)),
                } : undefined}
                onChange={ids => setDraft({ ...draft, ...keepEquipmentRooms(draft, ids) })} />
            ) : <p>Add equipment to the directory to choose members.</p>}
          </TabsPanel>
          <TabsPanel value="places" forceMount className="pt-3 data-[state=inactive]:hidden">
            {locations.length ? (
              <>
                <p className="mb-2 text-xs leading-5 text-ink-3">
                  Choose the places this system serves. Its equipment can be installed elsewhere.
                </p>
                {rooms && rooms.labels.length > 0 && (
                  <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-surface-2 p-2">
                    <Button className="min-h-11 md:min-h-8" size="sm" disabled={rooms.tooMany}
                      onClick={() => setDraft({ ...draft, ...rooms.selection })}>
                      Add {rooms.labels.length} equipment {rooms.labels.length === 1 ? "room" : "rooms"}
                    </Button>
                    <p className="max-h-20 min-w-0 flex-1 basis-44 overflow-y-auto text-xs leading-5 text-ink-2 [overflow-wrap:anywhere]">
                      {rooms.tooMany && <>Choose rooms individually to stay within {SYSTEM_LOCATION_LIMIT} places. </>}
                      {rooms.labels.join(" / ")}
                    </p>
                  </div>
                )}
                {!!draft.coverageSources?.length && (
                  <div className="mb-2 flex flex-wrap items-center gap-x-2">
                    <p className="min-w-0 flex-1 basis-40 text-xs leading-5 text-ink-2">
                      Added rooms follow your equipment selection until you save.
                    </p>
                    <Button size="sm" variant="ghost" className="min-h-11 md:min-h-8"
                      onClick={() => setDraft({ ...draft, ...keepEquipmentRooms(draft, draft.memberAssetIds, true) })}>
                      Undo added rooms
                    </Button>
                  </div>
                )}
                <SystemPicker label="Find places" placeholder="Room, floor or building"
                  options={locations} selected={draft.locationIds} limit={SYSTEM_LOCATION_LIMIT}
                  onChange={ids => setDraft({
                    ...draft, locationIds: ids,
                    coverageSources: draft.coverageSources?.filter(source => ids.includes(source.locationId)),
                  })} />
              </>
            ) : <p>Import a house model to choose places.</p>}
          </TabsPanel>
        </Tabs>
      </div>
    </Dialog>
    </>
  );
}

type DeleteReview = {
  systemId: string;
  systemName: string;
  accountId: string;
  updatedAtMs: number;
  memberAssetIds: string[];
  locationIds: string[];
};

export function DeleteSystemButton(current: DeleteReview) {
  const router = useRouter();
  const [review, setReview] = useState<(DeleteReview & { blocked: boolean }) | null>(null);
  const memberCount = review?.memberAssetIds.length ?? 0;
  const call = useAction(deleteSystem, {
    successTitle: "System deleted",
    showErrorToast: false,
    messages: {
      ...systemSessionMessages,
      invalid_request: "Reload Systems and review the current equipment and coverage before deleting.",
      system_changed: "This system changed. Close and review its latest details before deleting it.",
      system_has_work: "A task or its history references this system. Change its status to decommissioned to keep the record.",
      system_has_plans: "A maintenance plan references this system. Decommission it to keep the plan history.",
      system_has_routes: "Routes still link to this system. Unlink them first or decommission the system to keep those links.",
      system_has_projects: "A project references this system. Remove that link first or decommission the system.",
    },
    onSuccess: () => {
      setReview(null);
      router.refresh();
    },
  });

  function close() {
    if (call.pending) return;
    setReview(null);
    if (call.error) router.refresh();
  }

  return (
    <Dialog
      open={review !== null}
      onOpenChange={(next) => {
        if (call.pending) return;
        if (!next) return close();
        call.reset();
        setReview({ ...current, blocked: hasSystemDraft(current.systemId) });
      }}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11 sm:min-h-8"
          aria-label={`Delete ${current.systemName}`}
          icon={<Trash2 aria-hidden="true" />}
        >
          Delete system
        </Button>
      }
      title={`Delete ${review?.systemName ?? current.systemName}?`}
      description="Deleting a system keeps its equipment and history."
      footer={
        <>
          <Button variant="ghost" className="min-h-11 md:min-h-9" onClick={close} disabled={call.pending}>
            Cancel
          </Button>
          {review && !review.blocked && <Button variant="danger" loading={call.pending} onClick={() => call.run({
            systemId: review.systemId, expectedAccountId: review.accountId,
            expected: { updatedAtMs: review.updatedAtMs, memberAssetIds: review.memberAssetIds, locationIds: review.locationIds },
          })}>
            Delete it
          </Button>}
        </>
      }
    >
      {review?.blocked ? <p className="text-sm leading-6 text-ink-2">
        Resume editing this system and save or cancel your changes before deleting it.
      </p> : <p className="text-sm leading-6 text-ink-2">
        {memberCount > 0 && `This removes the grouping for ${memberCount} equipment record${memberCount === 1 ? "" : "s"}. `}
        Systems linked to routes, projects, maintenance plans or tasks must be kept.
      </p>}
      {call.error === null ? null : (
        <p role="alert" className="mt-3 text-sm font-medium text-overdue">
          {call.error}
        </p>
      )}
    </Dialog>
  );
}
