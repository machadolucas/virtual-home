"use client";

import { useRouter } from "next/navigation";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { ArrowRightLeft, PackageX } from "lucide-react";
import {
  ASSET_CATEGORIES,
  REPLACEMENT_REASONS,
  type AssetCategory,
  type ReplacementReason,
  type SystemKind,
} from "@/db/schema";
import { Button, Checkbox, Dialog, Field, Input, RadioGroup, Select, Textarea } from "@/ui";
import { CATEGORY_LABEL, REPLACEMENT_REASON_LABEL, SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import { useAction, type ActionResult } from "@/features/settings/actionClient";
import { emptyReplacement, replacementDetails, ReplacementProduct, type SavedProduct } from "@/features/assets/ReplacementProduct";
import { replaceEquipmentAndOpen, retireEquipment } from "@/server/actions/assets/equipment";

export interface SpareOption {
  value: string;
  label: string;
  hint: string;
  installed: boolean;
  updatedAtMs: number;
  hasAssignedLocation: boolean;
}

const ReplacementContext = createContext<{ dialog: ReactNode; paused: boolean } | null>(null);

/** Mount the button in Overview but keep its draft and save key with the whole record. */
export function ReplacementOptions({ activeUnit, children }: { activeUnit: boolean; children: ReactNode }) {
  const replacement = useContext(ReplacementContext);
  const details = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (replacement?.paused && details.current) details.current.open = true;
  }, [replacement?.paused]);
  if (!activeUnit && !replacement?.dialog) return null;
  return <details ref={details} className="rounded-md border border-line bg-surface">
    <summary className="min-h-11 cursor-pointer rounded-md px-3 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
      {activeUnit ? "Replace or take out of service" : "Replacement options"}
    </summary>
    <div className="flex flex-wrap items-center gap-3 px-3 pb-3">
      {replacement?.dialog}
      {children}
    </div>
  </details>;
}

async function submitReplacement(input: unknown): Promise<ActionResult<void>> {
  try {
    return await replaceEquipmentAndOpen(input);
  } catch (error) {
    // The App Router already queued this action's redirect. Acknowledging it here closes the
    // nested dialog without letting the redirect boundary remount retained record drafts.
    if (isRedirectError(error) && "handled" in error) return { ok: true, data: undefined };
    throw error;
  }
}

/**
 * "Replace equipment".
 *
 * The important thing about this flow is what it does *not* do: it does not edit the old unit into
 * being the new one. A replacement creates a second `asset` row and links the two, so the old
 * unit keeps every completion that was ever recorded against it and the new install is
 * unmistakably a different thing. Plans move forward; history stays where it happened.
 *
 * The two clone switches are the parts people get wrong, so they say what they mean:
 *  - consumables (the filter size it takes) almost always carry over;
 *  - Home Assistant links carry over **only if the same physical sensor stayed**, which is the
 *    exception, not the rule.
 */
export function ReplaceFlow({
  children,
  assetId,
  accountId,
  updatedAtMs,
  assetName,
  savedProduct,
  category,
  today,
  spares,
  systems,
  alreadyReplaced,
}: {
  children: ReactNode;
  assetId: string;
  accountId: string;
  updatedAtMs: number;
  assetName: string;
  savedProduct: SavedProduct;
  category: AssetCategory;
  today: string;
  spares: readonly SpareOption[];
  systems: { id: string; name: string; kind: SystemKind; role: string | null; updatedAtMs: number }[];
  alreadyReplaced: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [review, setReview] = useState({ accountId, updatedAtMs, spares, assetName, savedProduct, systems });
  const [moveSystems, setMoveSystems] = useState(false);
  const [existingAssetId, setExistingAssetId] = useState("");
  const spare = mode === "existing" ? review.spares.find(row => row.value === existingAssetId) : undefined;
  const [replacedOn, setReplacedOn] = useState(today);
  const [reason, setReason] = useState<ReplacementReason>("end_of_life");
  const [notes, setNotes] = useState("");
  const [cloneConsumables, setCloneConsumables] = useState(true);
  const [cloneHaLinks, setCloneHaLinks] = useState(false);
  const [newName, setNewName] = useState(assetName);
  const [newCategory, setNewCategory] = useState<AssetCategory>(category);
  const [product, setProduct] = useState(emptyReplacement);
  const [paused, setPaused] = useState(false);
  const edited = mode !== "new" || newName !== review.assetName || newCategory !== category ||
    Object.values(product).some(Boolean) || replacedOn !== today || reason !== "end_of_life" ||
    Boolean(notes) || !cloneConsumables || cloneHaLinks || moveSystems;

  const call = useAction(submitReplacement, {
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages: {
      replacement_changed: "The equipment changed. Refresh and check both units again.",
      replacement_systems_changed: "System memberships changed. Refresh and review the systems again.",
      replacement_system_role_conflict: "The spare has a different role in a system. Check the roles or turn off Move active system memberships.",
      replacement_spare_changed: "This spare is no longer available. Refresh and choose another unit.",
      replacement_links_conflict: "Check both units’ connections or turn off Copy the Home Assistant links.",
      account_changed: "Return to the account that started the replacement.",
    },
    successTitle: "Replacement recorded",
    onSuccess: () => { setOpen(false); setPaused(false); },
  });

  const active = useRecordActivity();
  const marker = useRef<HTMLSpanElement>(null);
  const dirty = paused || call.pending || call.unconfirmed || (open && edited);
  useLayoutEffect(() => {
    const scope = marker.current;
    if (!scope || !dirty) return;
    markEditorDirty(scope);
    return () => clearEditorDirty(scope);
  }, [dirty]);
  const dialog = alreadyReplaced && !dirty ? null : (
    <Dialog
      open={open && active}
      onOpenChange={next => {
        if (call.pending) return;
        if (!next) setPaused(edited || call.unconfirmed);
        if (next && !paused && !call.unconfirmed) {
          setReview({ accountId, updatedAtMs, spares, assetName, savedProduct, systems });
          setNewName(assetName);
          setNewCategory(category);
          setProduct(emptyReplacement);
          setMode("new");
          setCloneHaLinks(false);
          setCloneConsumables(true);
          setReplacedOn(today);
          setReason("end_of_life");
          setNotes("");
          setMoveSystems(false);
          setExistingAssetId("");
          call.reset();
        }
        setOpen(next);
      }}
      size="lg"
      trigger={
        <Button variant="secondary" size="sm" icon={<ArrowRightLeft aria-hidden="true" />}>
          {paused ? "Resume replacement" : "Replace equipment"}
        </Button>
      }
      title={`Replace ${review.assetName}`}
      description="The old unit keeps its service history. Active plans move to the replacement."
      footer={
        <>
          <Button variant="ghost" onClick={() => { setPaused(call.unconfirmed); setOpen(false); }} disabled={call.pending}>
            {call.unconfirmed ? "Close for now" : "Cancel"}
          </Button>
          <Button
            loading={call.pending}
            disabled={!replacedOn || (mode === "existing" ? !spare : !newName.trim())}
            onClick={() =>
              call.run({
                oldAssetId: assetId,
                review: { accountId: review.accountId, oldUpdatedAtMs: review.updatedAtMs,
                  ...(moveSystems ? { moveSystems: review.systems } : {}),
                  spare: spare ? { id: spare.value, updatedAtMs: spare.updatedAtMs } : null },
                replacedOn,
                reason,
                notes,
                cloneConsumables,
                cloneHaLinks,
                existingAssetId: mode === "existing" ? existingAssetId : null,
                newAsset:
                  mode === "new"
                    ? {
                        name: newName,
                        category: newCategory,
                        ...replacementDetails(product),
                      }
                    : undefined,
                idempotencyKey: call.idempotencyKey,
              })
            }
          >
            {call.unconfirmed ? "Confirm replacement" : "Record the replacement"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5" inert={call.pending || call.unconfirmed}>
        <RadioGroup
          ariaLabel="What replaced it"
          value={mode}
          onValueChange={(value) => setMode(value as "new" | "existing")}
          options={[
            {
              value: "new",
              label: "A brand-new unit",
              hint: "Creates a new record from the details below.",
            },
            {
              value: "existing",
              label: "A spare that is already recorded",
              hint:
                review.spares.length === 0
                  ? "No unattached spare is recorded, so this is unavailable."
                  : "Marks that spare as installed and links it to this one.",
              disabled: review.spares.length === 0,
            },
          ]}
        />

        {mode === "existing" ? (
          <Field label="Which spare" required help={spare ? <>
            <span className="block font-medium text-ink [overflow-wrap:anywhere]">{spare.hint}</span>
            {spare.installed ? "This unit is already in service. The swap date replaces its installation date. "
              : "The swap date becomes its installation date. "}
            {spare.hasAssignedLocation ? "It keeps its assigned location." : "It inherits the old unit’s assigned location, if any."}
          </> : "Choose the unit that took its place. Planned units appear first."}>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={existingAssetId}
                onValueChange={setExistingAssetId}
                placeholder="Choose a spare…"
                options={review.spares}
              />
            )}
          </Field>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Name"
              required
              className="sm:col-span-2"
              help={!newName.trim() ? "Give the replacement a name." : undefined}
            >
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  value={newName}
                  maxLength={200}
                  onChange={(event) => setNewName(event.target.value)}
                />
              )}
            </Field>
            <Field label="Category">
              {({ id }) => (
                <Select
                  id={id}
                  value={newCategory}
                  onValueChange={(value) => setNewCategory(value as AssetCategory)}
                  options={ASSET_CATEGORIES.map((entry) => ({
                    value: entry,
                    label: CATEGORY_LABEL[entry],
                  }))}
                />
              )}
            </Field>
            <ReplacementProduct previous={review.savedProduct} value={product} limit={500} onChange={setProduct} />
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Replaced on" required help="The day the swap actually happened.">
            {({ id, describedBy }) => (
              <Input
                id={id}
                type="date"
                aria-describedby={describedBy}
                value={replacedOn}
                onChange={(event) => setReplacedOn(event.target.value)}
              />
            )}
          </Field>
          <Field label="Why" required>
            {({ id }) => (
              <Select
                id={id}
                value={reason}
                onValueChange={(value) => setReason(value as ReplacementReason)}
                options={REPLACEMENT_REASONS.map((entry) => ({
                  value: entry,
                  label: REPLACEMENT_REASON_LABEL[entry],
                }))}
              />
            )}
          </Field>
        </div>

        <div className="flex flex-col gap-3">
          {review.systems.length > 0 && review.systems.length <= 200 && (
            <Checkbox
              checked={moveSystems}
              onCheckedChange={checked => setMoveSystems(checked === true)}
              label="Move active system memberships"
              hint={<>
                <span className="block [overflow-wrap:anywhere]">
                  {review.systems.map(row => [row.name, row.role || SYSTEM_KIND_LABEL[row.kind]].join(" · ")).join(", ")}
                </span>
                The replacement takes the old unit’s place in these systems. Existing tasks and history stay on the original unit.
              </>}
            />
          )}
          <Checkbox
            checked={cloneConsumables}
            onCheckedChange={(checked) => setCloneConsumables(checked === true)}
            label="Copy what it consumes"
            hint="The filter size, the battery type. Usually right — untick it if the new unit takes something different."
          />
          <Checkbox
            checked={cloneHaLinks}
            onCheckedChange={(checked) => setCloneHaLinks(checked === true)}
            label="Copy the Home Assistant links"
            hint="Copy live connections only if the physical device stayed in place. Missing and retired links stay with the old unit."
          />
        </div>

        <Field label="Note" help="What actually happened, in a sentence.">
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              rows={3}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Fan bearing seized after eleven years; same model fitted."
            />
          )}
        </Field>

        <p className="text-xs leading-5 text-ink-3">
          Replacement leaves open tasks unchanged. Record the work separately when it is done.
        </p>
      </div>
      {call.error && <p role="alert" className="mt-3 text-sm font-medium text-overdue">{call.error}</p>}
    </Dialog>
  );
  return <ReplacementContext.Provider value={{ dialog, paused }}>
    <span ref={marker} hidden data-unsaved data-preserve-on-refresh />
    {children}
  </ReplacementContext.Provider>;
}

/**
 * Retire a unit without a successor.
 *
 * Separate from replacing on purpose: "we took it out and nothing took its place" is a different
 * fact, and forcing it through the replacement flow would leave a `replaced_by` pointer that is
 * simply untrue.
 */
export function RetireButton({
  assetId,
  assetName,
  today,
}: {
  assetId: string;
  assetName: string;
  today: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<"removed" | "retired" | "lost">("removed");
  const [removedOn, setRemovedOn] = useState(today);
  const [notes, setNotes] = useState("");

  const call = useAction(retireEquipment, {
    successTitle: "Taken out of service",
    onSuccess: () => {
      setOpen(false);
      router.refresh();
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button variant="ghost" size="sm" icon={<PackageX aria-hidden="true" />}>
          Take out of service
        </Button>
      }
      title={`Take ${assetName} out of service`}
      description="Nothing is deleted. Its history stays, its Home Assistant links are retired rather than removed, and it disappears from the equipment list."
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            loading={call.pending}
            onClick={() => call.run({ assetId, status, removedOn, notes })}
          >
            Record it
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <RadioGroup
          ariaLabel="What happened to it"
          value={status}
          onValueChange={(value) => setStatus(value as "removed" | "retired" | "lost")}
          options={[
            {
              value: "removed",
              label: "Removed",
              hint: "Physically taken out and gone.",
            },
            {
              value: "retired",
              label: "Retired in place",
              hint: "Still there, deliberately not in use — a capped-off radiator, a disconnected alarm.",
            },
            { value: "lost", label: "Lost", hint: "Nobody knows where it went." },
          ]}
        />

        <Field label="When" required>
          {({ id }) => (
            <Input
              id={id}
              type="date"
              value={removedOn}
              onChange={(event) => setRemovedOn(event.target.value)}
            />
          )}
        </Field>

        <Field label="Note">
          {({ id }) => (
            <Textarea
              id={id}
              rows={2}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
            />
          )}
        </Field>

        {call.error === null ? null : (
          <p role="alert" className="text-sm font-medium text-overdue">
            {call.error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
