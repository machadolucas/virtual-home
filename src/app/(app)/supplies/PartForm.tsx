"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  Button,
  Checkbox,
  Field,
  IconButton,
  Input,
  Panel,
  Select,
  Textarea,
} from "@/ui";
import { PART_TRACKING_MODES, PART_UNITS, type PartTrackingMode, type PartUnit } from "@/db/schema";
import {
  KIT_RULE_DETAIL,
  KIT_RULE_TEXT,
} from "@/features/inventory/labels";
import {
  TRACKING_MODE_HELP,
  TRACKING_MODE_LABEL,
  readLeadTimeDays,
  readRestockQuantity,
  readRowQuantity,
} from "@/features/inventory/units";
import { confirmDiscardEdits } from "@/features/forms/unsaved";
import { useAction } from "@/features/settings/actionClient";
import { createSupplyFromForm, updatePart } from "@/server/actions/inventory/parts";
import type { QuantityUses } from "@/server/queries/inventory/quantityUses";

function shopName(link: string) {
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  const name = url.hostname.replace(/^www\./i, "");
  return name.length <= 200 ? name : null;
}

interface ProductMatch { partId: string; name: string; archived: boolean }
function productMatch(details: unknown): ProductMatch | null {
  if (typeof details !== "object" || !details) return null;
  const item = details as Partial<ProductMatch>;
  return typeof item.partId === "string" && typeof item.name === "string" && typeof item.archived === "boolean"
    ? { partId: item.partId, name: item.name, archived: item.archived } : null;
}

export interface PartFormOption {
  value: string;
  label: string;
  hint?: string;
}

export interface PartFormInitial {
  partId?: string;
  name: string;
  spec: string;
  dimensions: string;
  manufacturer: string;
  productCode: string;
  ean: string;
  trackingMode: PartTrackingMode;
  unit: PartUnit;
  isKit: boolean;
  stocked: boolean;
  reorderThreshold: string;
  reorderTarget: string;
  leadTimeDays: string;
  defaultStoragePlaceId: string;
  tracksLots: boolean;
  notes: string;
  components: { componentPartId: string; qty: string }[];
}

/**
 * Radix's `Select.Item` refuses an empty string value, so "nothing chosen" needs a sentinel. It is
 * mapped back to `""` the moment it leaves the control, so nothing downstream sees it.
 */
const NO_PLACE = "__none";
const ADDITIONAL_FIELDS = new Set([
  "spec",
  "dimensions",
  "manufacturer",
  "productCode",
  "ean",
  "reorderThresholdMilli",
  "reorderTargetMilli",
  "leadTimeDays",
  "tracksLots",
  "suppliers",
  "compatibility",
  "notes",
]);

export const EMPTY_PART: PartFormInitial = {
  name: "",
  spec: "",
  dimensions: "",
  manufacturer: "",
  productCode: "",
  ean: "",
  trackingMode: "discrete",
  unit: "pcs",
  isKit: false,
  stocked: true,
  reorderThreshold: "",
  reorderTarget: "",
  leadTimeDays: "",
  defaultStoragePlaceId: "",
  tracksLots: false,
  notes: "",
  components: [],
};

/**
 * The part form, used both for a new item and for editing an existing one.
 *
 * Two things it takes trouble over:
 *  - **The kit rule is explained where kits are created**, not in a help page. Ticking "this is a
 *    kit" reveals the sentence and the parts list, because that is the moment somebody forms a
 *    mental model of how counting works.
 *  - **Amounts are typed in units, stored in thousandths.** The field shows `0.75`, the action
 *    receives `750`, and a comma is accepted because a Finnish keyboard produces one.
 */
export function PartForm({
  initial,
  accountId,
  uses,
  storagePlaces,
  componentOptions,
  assetOptions,
  onDiscard,
}: {
  initial: PartFormInitial;
  accountId?: string;
  uses?: QuantityUses;
  storagePlaces: readonly PartFormOption[];
  componentOptions: readonly PartFormOption[];
  assetOptions: readonly PartFormOption[];
  onDiscard?: () => void;
}) {
  const router = useRouter();
  const editing = initial.partId !== undefined;
  const additionalDetails = useRef<HTMLDetailsElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState<PartFormInitial>(initial);
  const [compatibility, setCompatibility] = useState<
    { assetId: string; confidence: "confirmed" | "likely" | "unverified" }[]
  >([]);
  const [supplier, setSupplier] = useState({ supplierName: "", supplierSku: "", url: "" });

  const [editorAccount] = useState(accountId);
  const [match, setMatch] = useState<ProductMatch | null>(null);
  const [submitted, setSubmitted] = useState<Record<string, unknown> | null>(null);
  const duplicate = "This manufacturer and product code are already in Supplies.";
  function showMatch(_message: string, failure?: { error: string; details?: unknown }) {
    setMatch(failure?.error === "supply_product_exists" ? productMatch(failure.details) : null);
  }
  const create = useAction(createSupplyFromForm, {
    successTitle: "Item added",
    showErrorToast: false,
    keepUnconfirmedOn: ["unauthorized", "supply_account_changed"],
    onError: showMatch,
    messages: {
      supply_product_exists: duplicate,
      supply_account_changed: "Return to the account that started this supply.",
      supply_request_conflict: "The original supply was already saved with other details. Check Supplies before adding another.",
      duplicate_compatible_equipment: "Under “What it fits”, choose another unit or remove the duplicate row.",
    },
    onSuccess: (data) => router.push(`/supplies/${data.partId}`),
  });
  const update = useAction(updatePart, {
    successTitle: "Item saved",
    showErrorToast: false,
    onError: showMatch,
    messages: {
      supply_product_exists: duplicate,
      unit_in_use: "Amounts already use this unit. Review the Unit field before saving.",
      tracking_mode_fractional_use: "Some saved amounts use fractions. Review Counting before saving.",
      reorder_requires_whole_units: "Use whole numbers for the reorder threshold and target.",
    },
    onSuccess: () => router.refresh(),
  });
  const call = editing ? update : create;

  const set = <K extends keyof PartFormInitial>(key: K, value: PartFormInitial[K]): void => {
    if (match && (key === "manufacturer" || key === "productCode")) {
      setMatch(null);
      call.reset();
    }
    setForm((current) => ({ ...current, [key]: value }));
  };

  // The kit's contents are saved with the item, as one list. A row that cannot be read has to
  // block the save rather than be filtered out of it: dropping it created the kit without that
  // part and said "Item added".
  const componentErrors = form.components.map((row) => ({
    part: row.componentPartId === "" ? "Choose a part." : null,
    qty: readRowQuantity(row.qty).error,
  }));
  const componentsIncomplete =
    form.isKit &&
    !editing &&
    componentErrors.some((entry) => entry.part !== null || entry.qty !== null);

  const selectedEquipment = new Set<string>();
  const compatibilityErrors = compatibility.map(({ assetId }) => {
    if (!assetId) return undefined;
    if (selectedEquipment.has(assetId)) return "Already listed. Choose another unit or remove this row.";
    selectedEquipment.add(assetId);
    return undefined;
  });
  const duplicateEquipment = compatibilityErrors.some(Boolean);

  const leadTime = readLeadTimeDays(form.leadTimeDays);
  const previous = editing && initial.unit === form.unit && initial.trackingMode === form.trackingMode ? initial : undefined;
  const threshold = readRestockQuantity(form.reorderThreshold, form.trackingMode, previous?.reorderThreshold);
  const target = readRestockQuantity(form.reorderTarget, form.trackingMode, previous?.reorderTarget);
  const targetError = target.error ?? (threshold.qtyMilli !== null && target.qtyMilli !== null && target.qtyMilli < threshold.qtyMilli
    ? "Must be at least the reorder threshold." : null);
  const invalidPolicy = threshold.error !== null || targetError !== null || leadTime.error !== null;

  const missingSupplier = !supplier.supplierName.trim() && Boolean(supplier.url.trim() || supplier.supplierSku.trim());
  const suggestion = missingSupplier && shopName(supplier.url);
  const invalidForm = componentsIncomplete || invalidPolicy || duplicateEquipment || missingSupplier;
  const additionalError = invalidPolicy || duplicateEquipment || missingSupplier || !!match ||
    Object.keys(call.fieldErrors).some((field) => ADDITIONAL_FIELDS.has(field));
  useEffect(() => {
    if (additionalError && additionalDetails.current) additionalDetails.current.open = true;
  }, [additionalError, call.fieldErrors]);

  const submit = (): void => {
    if (call.pending) return;
    if (!editing && create.unconfirmed) {
      if (submitted) create.run(submitted);
      return;
    }
    if (invalidForm) return;
    setMatch(null);
    const base = {
      name: form.name,
      spec: form.spec,
      dimensions: form.dimensions,
      manufacturer: form.manufacturer,
      productCode: form.productCode,
      ean: form.ean,
      trackingMode: form.trackingMode,
      unit: form.unit,
      isKit: form.isKit,
      stocked: form.stocked,
      reorderThresholdMilli: threshold.qtyMilli,
      reorderTargetMilli: target.qtyMilli,
      leadTimeDays: leadTime.days,
      defaultStoragePlaceId:
        form.defaultStoragePlaceId === "" ? null : form.defaultStoragePlaceId,
      tracksLots: form.tracksLots,
      notes: form.notes,
    };

    if (editing) {
      update.run({ ...base, partId: initial.partId! });
      return;
    }

    const request = {
      ...base,
      expectedAccountId: editorAccount,
      requestId: create.idempotencyKey,
      components: (form.isKit ? form.components : []).flatMap((row) => {
        const { qtyMilli } = readRowQuantity(row.qty);
        if (row.componentPartId === "" || qtyMilli === null) return [];
        return [{ componentPartId: row.componentPartId, qtyMilli }];
      }),
      suppliers:
        supplier.supplierName.trim() === ""
          ? []
          : [
              {
                supplierName: supplier.supplierName,
                supplierSku: supplier.supplierSku,
                url: supplier.url,
                isPreferred: true,
              },
            ],
      compatibility: compatibility
        .filter((row) => row.assetId !== "")
        .map((row) => ({ assetId: row.assetId, confidence: row.confidence })),
    };
    setSubmitted(request);
    create.run(request);
  };

  const fieldError = (name: string): string | undefined => call.fieldErrors[name]?.[0];

  const nameField = (
    <Field
      label="Name"
      required
      error={fieldError("name")}
      help="What you would say out loud: “HEPA filter, kitchen hood”."
      className="sm:col-span-2"
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          value={form.name}
          onChange={(event) => set("name", event.target.value)}
          required
          autoComplete="off"
        />
      )}
    </Field>
  );

  const productFields = (
    <>
      <Field
        label="Specification"
        help="Size, grade, class — whatever decides whether it fits."
        error={fieldError("spec")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.spec}
            onChange={(event) => set("spec", event.target.value)}
            placeholder="F7, 200×200×46 mm"
          />
        )}
      </Field>

      <Field
        label="Dimensions"
        error={fieldError("dimensions")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.dimensions}
            onChange={(event) => set("dimensions", event.target.value)}
            placeholder="200 × 200 × 46 mm"
          />
        )}
      </Field>

      <Field
        label="Manufacturer"
        error={fieldError("manufacturer")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.manufacturer}
            onChange={(event) => set("manufacturer", event.target.value)}
          />
        )}
      </Field>

      <Field
        label="Product code"
        help="With the manufacturer this must be unique, so the same part is never entered twice."
        error={fieldError("productCode")}
      >
        {({ id, describedBy, invalid }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            value={form.productCode}
            onChange={(event) => set("productCode", event.target.value)}
            className="font-mono"
          />
        )}
      </Field>

      <Field
        label="Barcode (EAN)"
        error={fieldError("ean")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.ean}
            onChange={(event) => set("ean", event.target.value)}
            inputMode="numeric"
            className="font-mono"
          />
        )}
      </Field>
    </>
  );

  const storageField = (
    <Field
      label="Where it lives"
      help="The shelf or bin it is normally kept on."
      error={fieldError("defaultStoragePlaceId")}
    >
      {({ id, describedBy, invalid }) => (
        <Select
          id={id}
          describedBy={describedBy}
          invalid={invalid}
          value={form.defaultStoragePlaceId === "" ? NO_PLACE : form.defaultStoragePlaceId}
          onValueChange={(value) =>
            set("defaultStoragePlaceId", value === NO_PLACE ? "" : value)
          }
          options={[{ value: NO_PLACE, label: "No fixed place" }, ...storagePlaces]}
        />
      )}
    </Field>
  );

  const unitLocked = Boolean(uses?.unit.length);
  const discreteLocked = initial.trackingMode !== "discrete" && Boolean(uses?.discrete.length);
  const countingFields = (
    <>
      <Field
        label="Counting"
        required
        help={discreteLocked
          ? `Whole units are unavailable because of ${uses!.discrete.join(", ")}.`
          : TRACKING_MODE_HELP[form.trackingMode]}
        error={fieldError("trackingMode")}
      >
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            invalid={invalid}
            describedBy={describedBy}
            value={form.trackingMode}
            onValueChange={(value) => set("trackingMode", value as PartTrackingMode)}
            options={PART_TRACKING_MODES.map((mode) => ({
              value: mode,
              label: TRACKING_MODE_LABEL[mode],
              disabled: mode === "discrete" && discreteLocked,
              hint: TRACKING_MODE_HELP[mode],
            }))}
          />
        )}
      </Field>

      <Field
        label="Unit"
        required
        help={unitLocked
          ? `Keep ${initial.unit} for amounts already used in ${uses!.unit.join(", ")}.`
          : "The unit you buy and store it in."}
        error={fieldError("unit")}
      >
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            describedBy={describedBy}
            invalid={invalid}
            value={form.unit}
            disabled={unitLocked && form.unit === initial.unit}
            onValueChange={(value) => set("unit", value as PartUnit)}
            options={PART_UNITS.map(unit => ({ value: unit, label: unit, disabled: unitLocked && unit !== initial.unit }))}
          />
        )}
      </Field>
    </>
  );

  const reorderFields = (
    <>
      <Field
        label="Reorder threshold"
        help={`Below this, the item shows as “to buy”. In ${form.unit}.`}
        error={threshold.error ?? fieldError("reorderThresholdMilli")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.reorderThreshold}
            onChange={(event) => set("reorderThreshold", event.target.value)}
            inputMode={form.trackingMode === "discrete" ? "numeric" : "decimal"}
            placeholder="1"
            trailing={<span className="text-xs text-ink-3">{form.unit}</span>}
          />
        )}
      </Field>

      <Field
        label="Reorder target"
        help="How much to have after buying. Must be at least the threshold."
        error={targetError ?? fieldError("reorderTargetMilli")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.reorderTarget}
            onChange={(event) => set("reorderTarget", event.target.value)}
            inputMode={form.trackingMode === "discrete" ? "numeric" : "decimal"}
            placeholder="2"
            trailing={<span className="text-xs text-ink-3">{form.unit}</span>}
          />
        )}
      </Field>

      <Field
        label="Lead time"
        help="Days between ordering and having it in your hand. Shown on the shopping list."
        error={leadTime.error ?? fieldError("leadTimeDays")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            value={form.leadTimeDays}
            onChange={(event) => set("leadTimeDays", event.target.value)}
            inputMode="numeric"
            placeholder="7"
            trailing={<span className="text-xs text-ink-3">days</span>}
          />
        )}
      </Field>
    </>
  );

  const lotsField = (
    <Checkbox
      checked={form.tracksLots}
      onCheckedChange={(checked) => set("tracksLots", checked === true)}
      label="Track individual lots"
      hint="Turn on for anything with an expiry date or an opened/unopened distinction. Required for the estimate dial."
    />
  );

  const kitField = (
    <Checkbox
      checked={form.isKit}
      disabled={editing}
      onCheckedChange={(checked) => set("isKit", checked === true)}
      label="This is a kit — one box containing several parts"
      hint={
        editing
          ? "This cannot be changed later: the movements already recorded mean different things on each side of that line."
          : "You can only make this choice when creating the item."
      }
    />
  );

  const kitDetails = form.isKit ? (
    <Panel title="What is in the kit" subtitle={KIT_RULE_TEXT}>
      <p className="mb-4 max-w-prose text-sm leading-6 text-ink-2">{KIT_RULE_DETAIL}</p>

      <Checkbox
        checked={!form.stocked}
        onCheckedChange={(checked) => set("stocked", checked !== true)}
        label="I never buy this as a box — it is only a parts list"
        hint="Tick this for a kit that exists only to describe what belongs together. It will never carry stock and will never appear on the shopping list."
        className="mb-4"
      />

      {editing ? (
        <p className="text-sm text-ink-3">
          The contents of an existing kit are edited from the item page, so a change is one
          audited step rather than part of a larger save.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {form.components.length === 0 ? (
            <p className="text-sm text-ink-3">
              No contents listed yet. A kit with no contents cannot be opened.
            </p>
          ) : null}
          {form.components.map((row, index) => (
            <div key={index} className="flex flex-wrap items-end gap-2">
              <Field
                label="Part"
                className="min-w-48 flex-1"
                hideLabel={index > 0}
                error={componentErrors[index]?.part ?? undefined}
              >
                {({ id, describedBy, invalid }) => (
                  <Select
                    id={id}
                    describedBy={describedBy}
                    invalid={invalid}
                    ariaLabel="Part in the kit"
                    value={row.componentPartId}
                    onValueChange={(value) =>
                      setForm((current) => ({
                        ...current,
                        components: current.components.map((entry, i) =>
                          i === index ? { ...entry, componentPartId: value } : entry,
                        ),
                      }))
                    }
                    placeholder="Choose a part…"
                    options={componentOptions}
                  />
                )}
              </Field>
              <Field
                label="How many"
                className="w-28"
                hideLabel={index > 0}
                error={componentErrors[index]?.qty ?? undefined}
              >
                {({ id, describedBy, invalid, errorId }) => (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    aria-errormessage={errorId}
                    aria-label="How many of this part are in the kit"
                    value={row.qty}
                    onChange={(event) =>
                      setForm((current) => ({
                        ...current,
                        components: current.components.map((entry, i) =>
                          i === index ? { ...entry, qty: event.target.value } : entry,
                        ),
                      }))
                    }
                    inputMode="decimal"
                  />
                )}
              </Field>
              <IconButton
                label="Remove this part"
                variant="ghost"
                icon={<Trash2 aria-hidden="true" />}
                onClick={() =>
                  setForm((current) => ({
                    ...current,
                    components: current.components.filter((_, i) => i !== index),
                  }))
                }
              />
            </div>
          ))}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon={<Plus aria-hidden="true" />}
            onClick={() =>
              setForm((current) => ({
                ...current,
                components: [...current.components, { componentPartId: "", qty: "1" }],
              }))
            }
          >
            Add a part
          </Button>
        </div>
      )}
    </Panel>
  ) : null;

  const supplierDetails = !editing ? (
    <Panel
      title="Where you buy it"
      subtitle="Optional. It groups the shopping list and gives you a link to click."
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Supplier" error={missingSupplier ? "Name the supplier to save its link or article number." : undefined}>
          {({ id, describedBy, invalid }) => (
            <>
              <Input
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                value={supplier.supplierName}
                onChange={(event) =>
                  setSupplier((current) => ({ ...current, supplierName: event.target.value }))
                }
                placeholder="Motonet"
              />
              {suggestion && (
                <Button type="button" size="sm" variant="secondary" className="h-auto min-h-11 max-w-full whitespace-normal [overflow-wrap:anywhere]"
                  onClick={() => setSupplier(current => ({ ...current, supplierName: suggestion }))}>
                  Use {suggestion}
                </Button>
              )}
            </>
          )}
        </Field>
        <Field label="Their article number">
          {({ id }) => (
            <Input
              id={id}
              value={supplier.supplierSku}
              onChange={(event) =>
                setSupplier((current) => ({ ...current, supplierSku: event.target.value }))
              }
              className="font-mono"
            />
          )}
        </Field>
        <Field label="Link" error={fieldError("suppliers")}>
          {({ id, describedBy, invalid }) => (
            <Input
              id={id}
              type="url"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              value={supplier.url}
              onChange={(event) =>
                setSupplier((current) => ({ ...current, url: event.target.value }))
              }
              placeholder="https://…"
            />
          )}
        </Field>
      </div>
    </Panel>
  ) : null;

  const compatibilityDetails = !editing && assetOptions.length > 0 ? (
    <Panel
      title="What it fits"
      subtitle="Record which units this item may fit. After saving, choose Set amount for any unit that uses it."
    >
      <div className="flex flex-col gap-3">
        {compatibility.map((row, index) => (
          <div key={index} className="flex flex-wrap items-end gap-2">
            <Field
              label="Equipment"
              className="min-w-48 flex-1"
              hideLabel={index > 0}
              error={compatibilityErrors[index]}
            >
              {({ id, describedBy, invalid }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  invalid={invalid}
                  ariaLabel="Equipment this part fits"
                  value={row.assetId}
                  onValueChange={(value) =>
                    setCompatibility((current) =>
                      current.map((entry, i) => (i === index ? { ...entry, assetId: value } : entry)),
                    )
                  }
                  placeholder="Choose equipment…"
                  options={assetOptions}
                />
              )}
            </Field>
            <Field label="How sure" className="w-44" hideLabel={index > 0}>
              {({ id }) => (
                <Select
                  id={id}
                  ariaLabel="How sure this part fits"
                  value={row.confidence}
                  onValueChange={(value) =>
                    setCompatibility((current) =>
                      current.map((entry, i) =>
                        i === index
                          ? {
                              ...entry,
                              confidence: value as "confirmed" | "likely" | "unverified",
                            }
                          : entry,
                      ),
                    )
                  }
                  options={[
                    { value: "confirmed", label: "Confirmed", hint: "It has been fitted." },
                    { value: "likely", label: "Likely", hint: "The specification matches." },
                    {
                      value: "unverified",
                      label: "Unverified",
                      hint: "A guess worth recording.",
                    },
                  ]}
                />
              )}
            </Field>
            <IconButton
              label="Remove this equipment"
              variant="ghost"
              icon={<Trash2 aria-hidden="true" />}
              onClick={() =>
                setCompatibility((current) => current.filter((_, i) => i !== index))
              }
            />
          </div>
        ))}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          icon={<Plus aria-hidden="true" />}
          onClick={() =>
            setCompatibility((current) => [
              ...current,
              { assetId: "", confidence: "likely" as const },
            ])
          }
        >
          Add equipment
        </Button>
      </div>
    </Panel>
  ) : null;

  const notesField = (
    <Field
      label="Anything worth remembering"
      hideLabel
      error={fieldError("notes")}
    >
      {({ id, describedBy, invalid, errorId }) => (
        <Textarea
          id={id}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          aria-errormessage={errorId}
          aria-label="Notes about this item"
          value={form.notes}
          onChange={(event) => set("notes", event.target.value)}
          rows={4}
          placeholder="“The 46 mm depth is the one that fits; the 25 mm rattles.”"
        />
      )}
    </Field>
  );

  return (
    <form data-unsaved
      ref={formRef}
      className="flex flex-col gap-5"
      onInvalidCapture={(event) => {
        const details = additionalDetails.current;
        // Open a collapsed section before the browser tries to focus an invalid field.
        if (event.target instanceof Node && details?.contains(event.target)) details.open = true;
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <fieldset disabled={call.pending || create.unconfirmed} inert={call.pending || create.unconfirmed}
        className="flex min-w-0 flex-col gap-5">
      {editing ? (
        <>
          <Panel title="What it is">
            <div className="grid gap-4 sm:grid-cols-2">
              {nameField}
              {productFields}
              {storageField}
            </div>
          </Panel>
          <Panel title="How it is counted">
            <div className="grid gap-4 sm:grid-cols-2">
              {countingFields}
              {reorderFields}
              <div className="flex flex-col gap-3 sm:col-span-2">
                {lotsField}
                {kitField}
              </div>
            </div>
          </Panel>
          {kitDetails}
          <details open>
            <summary className="cursor-pointer py-2 font-medium">Notes (optional)</summary>
            <Panel title="Notes">{notesField}</Panel>
          </details>
        </>
      ) : (
        <>
          <Panel>
            <div className="grid gap-4 sm:grid-cols-2">
              {nameField}
              {countingFields}
              {storageField}
              {form.trackingMode === "estimated" ? (
                <div className="sm:col-span-2">{lotsField}</div>
              ) : null}
              <div className="sm:col-span-2">{kitField}</div>
            </div>
          </Panel>
          {kitDetails}
          <details ref={additionalDetails} className="rounded-lg border border-line">
            <summary className="cursor-pointer rounded-lg px-4 py-3 font-medium focus-visible:outline-2 focus-visible:outline-offset-2">
              Additional details <span className="font-normal text-ink-3">(optional)</span>
              {additionalError ? <span className="ml-2 text-sm text-overdue">Needs attention</span> : null}
            </summary>
            <div className="flex flex-col gap-4 px-4 pb-4">
              <Panel title="Product details">
                <div className="grid gap-4 sm:grid-cols-2">{productFields}</div>
              </Panel>
              <Panel title="Restocking">
                <div className="grid gap-4 sm:grid-cols-2">
                  {reorderFields}
                  {form.trackingMode === "estimated" ? null : (
                    <div className="sm:col-span-2">{lotsField}</div>
                  )}
                </div>
              </Panel>
              {supplierDetails}
              {compatibilityDetails}
              <Panel title="Notes">{notesField}</Panel>
            </div>
          </details>
        </>
      )}

      </fieldset>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-line bg-surface/95 py-3 backdrop-blur">
        {call.error !== null && (
          <p role="alert" className="max-h-[30dvh] w-full overflow-y-auto text-sm font-medium text-overdue [overflow-wrap:anywhere]">
            {create.unconfirmed ? "Save not confirmed. Check the original details without adding the item twice." : call.error}
            {match && (
              <Link href={`/supplies/${encodeURIComponent(match.partId)}`} scroll={false} prefetch={false}
                className="block min-h-11 py-3 text-accent-text underline">
                Open {match.name}{match.archived ? " (archived)" : ""}
              </Link>
            )}
          </p>
        )}
        <Button type="submit" variant="primary" loading={call.pending} disabled={invalidForm && !create.unconfirmed}>
          {editing ? "Save changes" : create.unconfirmed ? "Confirm original item" : "Add the item"}
        </Button>
        <Button
          data-discard-editor={onDiscard ? undefined : true}
          type="button"
          variant="ghost"
          onClick={() => {
            if (!onDiscard) router.back();
            else if (confirmDiscardEdits(formRef.current)) onDiscard();
          }}
          disabled={call.pending || create.unconfirmed}
        >
          {onDiscard ? "Discard changes" : "Cancel"}
        </Button>
        {call.error === null && <span className="text-xs text-ink-3">
          {editing
            ? "Adding an item does not add stock. Record a purchase or a stock take for that."
            : form.isKit && !form.stocked
              ? "This kit is a parts list only and has no stock."
              : "Stock starts at zero. Use Add purchase after saving to record what arrived."}
        </span>}
      </div>

    </form>
  );
}
