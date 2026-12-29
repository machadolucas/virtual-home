import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import { matchingSystems, NameReview, systemOptions } from "./systems/NameReview";
import { SYMBOL_LABEL, type PlacementSymbol } from "@/house/model/placementSymbols";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import type { equipmentRooms } from "@/features/assets/coverageRooms";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { useAction } from "@/features/settings/actionClient";
import { SystemSaveGuard, systemSessionMessages } from "./systems/SystemSaveGuard";
import { addSystemMembers, upsertSystem } from "@/server/actions/assets/systems";
import type { SystemChoice } from "@/server/queries/assets/systemChoices";
import type { ImportSystemReviewInput } from "@/server/queries/ha/importSystemReview";
import { Button, Checkbox, Dialog, Field, Input, SegmentedControl, Select, focusRingInset } from "@/ui";

export interface SystemReview {
  accountId: string;
  /** A record sends only its own matching member ID and the total size of each system. */
  systems: (SystemChoice & { memberCount?: number })[];
  rows: { id: string; name: string; locationPath: string | null; houseSymbol: PlacementSymbol | null; hidden: boolean; reference?: string }[];
  expectedImport?: ImportSystemReviewInput;
  rooms?: ReturnType<typeof equipmentRooms>;
  expectedHouseGroup?: {
    accountId: string;
    group: string;
    rows: { assetId: string; reviewHash: string }[];
  };
}

export interface SystemReceipt {
  systemId: string;
  name: string;
  addedCount: number;
}

const messages = {
  system_request_conflict: "A different selection was saved. Close and reopen Systems to check the result.",
  ...systemSessionMessages,
  house_group_changed: "The equipment or its system membership changed. Refresh the groups and choose again.",
  system_name_taken: "An active system already uses that name. Choose it or enter another name.",
  ha_link_account_changed: "The signed-in account changed. Return to the account that imported this equipment.",
  ha_import_unavailable: "This import has changed or expired. Review the units in Equipment before grouping them.",
  equipment_changed: "A selected unit, room or House symbol changed. Refresh the list and choose again.",
  system_changed: "That system changed. Refresh to see the current list or choose another system.",
  system_full: `A system can have up to ${SYSTEM_MEMBER_LIMIT} units. Choose another system or select fewer units.`,
};

function units(count: number) {
  return `${count} ${count === 1 ? "unit" : "units"}`;
}

export function AddToSystemDialog({
  review: { accountId, systems, rows, expectedImport, expectedHouseGroup, rooms: directoryRooms },
  picker,
  returnFocusRef,
  onCancel,
  onSaved,
}: {
  review: SystemReview;
  picker?: { name: string; kind: string; content: ReactNode; onRefresh: () => void; destinationId?: string;
    reviewAll?: boolean; rooms?: ReturnType<typeof equipmentRooms> };
  returnFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onSaved: (receipt: SystemReceipt) => void;
}) {
  const active = useRecordActivity();
  const formId = useId();
  const [choosing, setChoosing] = useState(Boolean(picker && !picker.reviewAll));
  const [coverRooms, setCoverRooms] = useState(false);
  const rooms = picker?.rooms ?? directoryRooms;
  const step = useRef<HTMLDivElement>(null);
  const sameName = picker ? matchingSystems(systems, picker.name) : [];
  const fixed = picker?.destinationId;
  const [mode, setMode] = useState<"existing" | "new">(fixed || (picker ? sameName : systems).length ? "existing" : "new");
  const exact = sameName.length === 1 ? sameName[0] : undefined;
  const [systemId, setSystemId] = useState(fixed ?? (exact && exact.kind === picker?.kind ? exact.id : ""));
  const [name, setName] = useState(sameName.length ? "" : picker?.name ?? "");
  const [kind, setKind] = useState(picker?.kind ?? "");
  const creating = mode === "new";
  const matches = creating ? matchingSystems(systems, name) : [];
  const [separate, setSeparate] = useState(false);
  const system = creating ? undefined : systems.find(choice => choice.id === systemId);
  const members = new Set(system?.memberAssetIds);
  const additions = rows.filter(row => !members.has(row.id));
  const skipped = rows.length - additions.length;
  const hidden = rows.filter(row => row.hidden).length;
  const tooMany = (system?.memberCount ?? members.size) + additions.length > SYSTEM_MEMBER_LIMIT;

  const create = useAction(upsertSystem, {
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages,
    showErrorToast: false,
    onSuccess: result => onSaved({ ...result, name: name.trim(), addedCount: rows.length }),
  });
  const add = useAction(addSystemMembers, {
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages,
    showErrorToast: false,
    onSuccess: result => onSaved({ ...result, name: system!.name }),
  });
  const call = creating ? create : add;
  const stale = Boolean(picker && (call.error === messages.house_group_changed ||
    call.error === messages.equipment_changed || call.error === messages.system_changed));
  const locked = call.pending || call.unconfirmed || stale;
  const ready = !tooMany && (creating ? Boolean(name.trim() && kind && (!matches.length || (separate && !picker))) : Boolean(system && additions.length));

  // Keep the search, checks and edited destination when moving between the two steps.
  useLayoutEffect(() => {
    if (active) step.current?.focus();
  }, [choosing, active]);

  function submit() {
    if (choosing || stale || call.pending || !ready) return;
    const expectedSymbols = additions.map(row => ({ assetId: row.id, houseSymbol: row.houseSymbol }));
    const checks = { expectedAccountId: accountId, expectedSymbols, expectedImport, ...(expectedHouseGroup && { expectedHouseGroup }) };
    if (creating) {
      create.run({
        name: name.trim(), kind,
        ...(!picker && { reviewedActiveNames: matches.map(row => row.id) }),
        ...checks,
        ...(coverRooms && rooms && !rooms.tooMany ? rooms.selection : {}),
        members: rows.map(row => ({ assetId: row.id })),
        idempotencyKey: create.idempotencyKey,
      });
    } else if (system) {
      add.run({
        systemId, assetIds: additions.map(row => row.id), ...checks,
        expectedTarget: { name: system.name, kind: system.kind }, idempotencyKey: add.idempotencyKey,
      });
    }
  }

  function cancel() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    if (picker && (call.unconfirmed || stale)) picker.onRefresh();
    else onCancel();
  }

  return (
    <>
    <SystemSaveGuard active={call.unconfirmed} />
    <Dialog
      open={active}
      hideClose
      onOpenAutoFocus={picker ? event => { event.preventDefault(); step.current?.focus(); } : undefined}
      onOpenChange={open => { if (!open) cancel(); }}
      returnFocusRef={returnFocusRef}
      title={choosing && picker ? `${picker.name} in House` : "Add to system"}
      description={choosing ? fixed && system ? `Choose equipment to add to ${system.name}.`
        : "Choose equipment to group by its saved House symbol."
        : `${units(rows.length)} selected${hidden ? ` · ${hidden} hidden by the filter` : ""}`}
      footer={
        <>
          {picker && !choosing && !call.unconfirmed && !stale
            ? <Button variant="ghost" className="min-h-11 md:min-h-9" disabled={call.pending}
                onClick={() => { call.reset(); setCoverRooms(false); setChoosing(true); }}>Edit selection</Button>
            : <Button variant="ghost" className="min-h-11 md:min-h-9" disabled={call.pending} onClick={cancel}>
                Cancel
              </Button>}
          {stale && picker
            ? <Button className="min-h-11 md:min-h-9" onClick={picker.onRefresh}>Refresh groups</Button>
            : choosing
            ? <Button key="review" variant="primary" className="min-h-11 md:min-h-9" disabled={!rows.length}
                onClick={() => setChoosing(false)}>
                Review {rows.length ? units(rows.length) : "selection"}
              </Button>
            : <Button key="save" type="submit" form={formId} variant="primary" className="min-h-11 md:min-h-9"
                disabled={!ready} loading={call.pending}>
                {call.unconfirmed ? "Confirm save" : creating ? "Create system" : system ? `Add ${units(additions.length)}` : "Add to system"}
              </Button>}
        </>
      }
    >
      {picker && <div ref={step} tabIndex={-1} role="group" className={focusRingInset}
        aria-label={choosing ? "Equipment selection" : fixed ? `Review ${units(rows.length)}` : `Choose a system for ${units(rows.length)}`}>
        <div hidden={!choosing}>{picker.content}</div>
      </div>}
      {!choosing && <form id={formId} className="space-y-4" onSubmit={event => { event.preventDefault(); submit(); }}>
        {!fixed && systems.length > 0 && (
          <SegmentedControl<"existing" | "new">
            ariaLabel="Destination"
            fullWidth
            className="[&_button]:min-h-11 md:[&_button]:min-h-8"
            value={mode}
            onValueChange={next => {
              call.reset();
              setCoverRooms(false);
              setSeparate(false);
              setMode(next);
            }}
            items={[
              { value: "existing", label: "Existing system", disabled: locked },
              { value: "new", label: "New system", disabled: locked },
            ]}
          />
        )}
        {creating ? (
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
            <Field label="Name" required error={create.fieldErrors.name?.[0]}>
              {({ id, invalid, describedBy }) => (
                <Input id={id} autoFocus={!picker} required maxLength={200} disabled={locked}
                  aria-invalid={invalid} aria-describedby={describedBy}
                  value={name} onChange={event => {
                    if (create.error === messages.system_name_taken) create.reset();
                    setSeparate(false);
                    setName(event.target.value);
                  }} />
              )}
            </Field>
            <Field label="Kind" required>
              {({ id }) => (
                <Select id={id} required disabled={locked} value={kind} onValueChange={setKind}
                  options={Object.entries(SYSTEM_KIND_LABEL).map(([value, label]) => ({ value, label }))} />
              )}
            </Field>
          </div>
        ) : fixed && system ? (
          <div className="text-sm [overflow-wrap:anywhere]">
            <p className="font-semibold">{system.name}</p>
            <p className="mt-1 text-xs text-ink-2">{SYSTEM_KIND_LABEL[system.kind]} · {units(members.size)} already in this system</p>
          </div>
        ) : (
          <Field label="System" required>
            {({ id }) => (
              <Select id={id} required disabled={locked} value={systemId}
                placeholder="Choose a system"
                onValueChange={id => {
                  add.reset();
                  setSystemId(id);
                }}
                options={systemOptions(systems, choice =>
                  `${SYSTEM_KIND_LABEL[choice.kind]} · ${units(choice.memberCount ?? choice.memberAssetIds.length)}`)}
              />
            )}
          </Field>
        )}
        {creating && <NameReview matches={matches} disabled={locked} keepSeparate={separate}
          onKeepSeparate={picker ? undefined : setSeparate}
          onUse={id => {
            create.reset();
            add.reset();
            setSeparate(false);
            setCoverRooms(false);
            setSystemId(id);
            setMode("existing");
          }} />}
        {creating && rooms && !rooms.tooMany && rooms.labels.length > 0 && (
          <div className="[overflow-wrap:anywhere]">
            <Checkbox disabled={locked} checked={coverRooms} onCheckedChange={value => setCoverRooms(value === true)}
              label={`Also cover ${rooms.labels.length} equipment ${rooms.labels.length === 1 ? "room" : "rooms"}`}
              hint={rooms.labels.length <= 3 ? rooms.labels.join(", ") : "Only include rooms this system serves."} />
            {rooms.labels.length > 3 && <details className="pl-7 text-xs text-ink-2">
              <summary className="min-h-11 cursor-pointer py-3 font-medium text-accent-text sm:min-h-8 sm:py-2">Review rooms</summary>
              <ul className="max-h-36 space-y-1 overflow-y-auto" tabIndex={0}>
                {rooms.labels.map((label, index) => <li key={rooms.selection.locationIds[index]}>{label}</li>)}
              </ul>
            </details>}
          </div>
        )}
        {system && skipped > 0 && (
          <p role="status">{skipped} already in this system. {additions.length ? "Only new members will be added." : "Nothing to add."}</p>
        )}
        {(tooMany || call.error) && (
          <p role="alert" className="font-medium text-overdue">{call.error ?? messages.system_full}</p>
        )}
        <ul aria-label="Selected equipment" tabIndex={0}
          className="max-h-52 divide-y divide-line overflow-y-auto rounded-md border border-line focus-visible:outline-ring">
          {rows.map(row => (
            <li key={row.id} className="px-3 py-2 [overflow-wrap:anywhere]">
              <span className="font-medium text-ink">{row.name}</span>
              <span className="block text-xs leading-5 text-ink-2">
                {[row.locationPath, row.houseSymbol && SYMBOL_LABEL[row.houseSymbol], row.reference,
                  row.hidden && "Hidden by the filter", members.has(row.id) && "Already in system"]
                  .filter(Boolean).join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      </form>}
    </Dialog>
    </>
  );
}
