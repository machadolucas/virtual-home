"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { HA_LINK_ROLES, type HaLinkRole } from "@/db/schema/assets";
import { HA_LINK_ROLE_HELP, HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { defaultEquipmentEntityRole } from "@/features/assets/equipmentEntityRole";
import { useAction } from "@/features/settings/actionClient";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { linkHaEntity } from "@/server/actions/assets/haLinks";
import type { LinkableEntity } from "@/server/queries/ha/registry";
import { Button, Dialog, Field, Input, Textarea } from "@/ui";
import { focusRing } from "@/ui/cn";
import type { LinkRow } from "./LinksPanel";

type Search = { query: string; page: number };
type Results = { entities: LinkableEntity[]; hasMore: boolean };
const accountChanged = "Sign back into the account that opened this equipment to link an entity.";

export function AddLinkDialog({ assetId, accountId, links, label = "Link an entity" }: { assetId: string; accountId: string; links: readonly LinkRow[]; label?: string }) {
  const router = useRouter();
  const active = useRecordActivity();
  const input = useRef<HTMLInputElement>(null);
  const nextControl = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState<Search>({ query: "", page: 1 });
  const [reply, setReply] = useState<{ search: Search; data?: Results; error?: string } | null>(null);
  const [choice, setChoice] = useState<LinkableEntity | null>(null);
  const previousChoice = useRef(choice);
  const [role, setRole] = useState<HaLinkRole>("status");
  const [replaceDevicePrimaryId, setReplaceDevicePrimaryId] = useState<string>();
  const [notes, setNotes] = useState("");
  const [confirming, setConfirming] = useState(false);
  const call = useAction(async (payload: Parameters<typeof linkHaEntity>[0]) => {
    const result = await linkHaEntity(payload);
    if (!result.ok && !["internal", "unauthorized", "ha_link_account_changed"].includes(result.error)) setConfirming(false);
    return result;
  }, {
    successTitle: "Linked to Home Assistant", showErrorToast: false,
    messages: { ha_link_account_changed: accountChanged,
      ha_device_primary_changed: "The whole-device primary link changed. Choose Status / reading to keep it, or reopen Connections to review it.", ha_entity_unavailable: "This entity is no longer available. Choose another entity." },
    onSuccess: () => { setConfirming(false); setOpen(false); setChoice(null); setNotes(""); setRole("status"); router.refresh(); },
  });
  const uncertain = call.unconfirmed || confirming;
  const locked = call.pending || uncertain;
  const current = reply?.search === search ? reply : null;
  useLayoutEffect(() => {
    if (choice !== previousChoice.current && active && open) {
      (choice ? nextControl.current : input.current)?.focus();
    }
    previousChoice.current = choice;
  }, [choice, active, open]);
  useEffect(() => {
    if (!active || !open || choice) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setReply({ search, error: "Home Assistant search timed out." });
    }, 10000);
    const debounce = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: search.query, page: String(search.page) });
        const response = await fetch(`/api/equipment/${encodeURIComponent(assetId)}/ha-entities?${params}`, {
          signal: controller.signal, cache: "no-store", headers: { "x-vh-account": accountId },
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) { setReply({ search, error: accountChanged }); return; }
        if (!response.ok) throw new Error("search failed");
        const data = await response.json() as Results;
        if (!controller.signal.aborted) setReply({ search, data });
      } catch {
        if (!controller.signal.aborted) setReply({ search, error: "Home Assistant entities could not be loaded." });
      } finally { clearTimeout(timeout); }
    }, search.query ? 160 : 0);
    return () => { controller.abort(); clearTimeout(debounce); clearTimeout(timeout); };
  }, [open, active, choice, search, assetId, accountId]);

  function openDialog(next: boolean) {
    if (locked) return;
    setOpen(next);
    if (next) setSearch(value => ({ ...value }));
  }
  function changeChoice() {
    setChoice(null);
    setRole("status");
    setSearch(value => ({ ...value }));
    call.reset();
  }

  return <Dialog open={open && active} onOpenChange={openDialog} title="Link a Home Assistant entity" size="lg"
    onOpenAutoFocus={event => { if (!choice) { event.preventDefault(); input.current?.focus(); } }}
    description="Choose a reading or control to show on this equipment."
    trigger={<Button variant="secondary" size="sm" icon={<Plus aria-hidden="true" />}>{label}</Button>}
    footer={<>
      <Button variant="ghost" disabled={locked} onClick={() => openDialog(false)}>Cancel</Button>
      <Button ref={nextControl} variant="primary" loading={call.pending} disabled={!choice}
        onClick={() => {
          if (!choice || call.pending) return;
          setConfirming(uncertain);
          call.run({ assetId, expectedAccountId: accountId, registryId: choice.registryId, role, notes,
            replaceDevicePrimaryId, idempotencyKey: call.idempotencyKey });
        }}>{uncertain ? "Confirm link" : "Link it"}</Button>
    </>}>
    {!choice ? <div className="space-y-3">
      <Field label="Search Home Assistant" help="Search by name, room, device or entity ID.">
        {({ id, describedBy }) => <Input ref={input} id={id} type="search" aria-describedby={describedBy} maxLength={160}
          value={search.query} onChange={event => setSearch({ query: event.target.value, page: 1 })} />}
      </Field>
      {!current ? <p role="status" className="text-sm text-ink-3">Loading entities…</p> : current.error ? <>
        <p role="alert" className="text-sm text-overdue">{current.error}</p>
        <Button size="sm" onClick={() => setSearch({ ...search })}>Retry search</Button>
      </> : current.data && <>
        {!current.data.entities.length && <p role="status" className="text-sm text-ink-2">{search.query
          ? "No matching entities. Try another name or room."
          : "No available entities on this page. Disabled, hidden and removed entries are left out."}</p>}
        <ul aria-label="Home Assistant entities" className="max-h-64 overflow-auto divide-y divide-line">
          {current.data.entities.map(entity => {
            const here = links.find(link => link.haEntityRegistryId === entity.registryId);
            const context = [entity.belongsToDevice ? "Same device" : null, entity.deviceName, entity.areaName,
              entity.state === null ? null : ["unknown", "unavailable"].includes(entity.state) ? "Reading unavailable"
                : [entity.state, entity.unitOfMeasurement].filter(Boolean).join(" "),
              here ? `Linked here · ${here.linkState === "retired" ? "Retired" : HA_LINK_ROLE_LABEL[here.role]}`
                : entity.linkedAssetName && `Also linked to ${entity.linkedAssetName}`].filter(Boolean).join(" · ");
            return <li key={entity.registryId}><button type="button" disabled={Boolean(here)}
              className="flex min-h-11 w-full flex-col items-start gap-0.5 rounded px-2 py-2 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring disabled:text-ink-3"
              onClick={() => {
                setChoice(entity); setReplaceDevicePrimaryId(undefined); setRole(defaultEquipmentEntityRole(entity, links));
              }}>
              <span className="font-medium [overflow-wrap:anywhere]">{entity.name}</span>
              <span className="text-xs text-ink-2 [overflow-wrap:anywhere]">{[entity.name !== entity.entityId && entity.entityId, context].filter(Boolean).join(" · ")}</span>
            </button></li>;
          })}
        </ul>
        {(search.page > 1 || current.data.hasMore) && <div className="flex items-center gap-2">
          <Button size="sm" disabled={search.page === 1} onClick={() => setSearch({ ...search, page: search.page - 1 })}>Previous entities</Button>
          <span className="text-sm">Page {search.page}</span>
          <Button size="sm" disabled={!current.data.hasMore} onClick={() => setSearch({ ...search, page: search.page + 1 })}>Next entities</Button>
        </div>}
      </>}
    </div> : <div className="space-y-3">
      <p className="text-sm [overflow-wrap:anywhere]"><strong>{choice.name}</strong>
        <span className="block text-xs text-ink-2">{[choice.name !== choice.entityId && choice.entityId, choice.deviceName, choice.areaName].filter(Boolean).join(" · ")}</span>
      </p>
      <Button disabled={locked} size="sm" variant="secondary" onClick={changeChoice}>Choose another entity</Button>
      <details className="rounded border border-line p-3">
        <summary className="cursor-pointer text-sm font-medium">Role and note · {HA_LINK_ROLE_LABEL[role]}</summary>
        <fieldset disabled={locked} className="mt-3 space-y-3">
          <Field label="What it is for" help={HA_LINK_ROLE_HELP[role]}>
            {({ id, describedBy }) => <select id={id} aria-describedby={describedBy} disabled={locked} value={role}
              className={`min-h-11 w-full rounded-sm border border-line-strong bg-surface-2 px-2.5 text-base text-ink md:min-h-9 md:text-sm ${focusRing}`}
              onChange={event => {
                const value = event.currentTarget.value as HaLinkRole;
                setRole(value);
                setReplaceDevicePrimaryId(value === "primary" ? links.find(link => link.role === "primary" && link.linkKind === "device")?.id : undefined);
              }}>
              {HA_LINK_ROLES.map(value => <option key={value} value={value}
                disabled={(value === "primary" || value === "battery_level") &&
                  links.some(link => link.role === value && (value !== "primary" || link.linkKind === "entity"))}>
                {HA_LINK_ROLE_LABEL[value]}
              </option>)}
            </select>}
          </Field>
          <Field label="Note">{({ id }) => <Textarea id={id} rows={2} maxLength={500} value={notes} onChange={event => setNotes(event.target.value)} />}</Field>
        </fieldset>
      </details>
    </div>}
    {call.error && <p role="alert" className="mt-3 text-sm text-overdue">{call.error}</p>}
  </Dialog>;
}
