"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Radio, Trash2 } from "lucide-react";
import {
  ASSET_CATEGORIES,
  ASSET_STATUSES,
  CONSUMABLE_ROLES,
  DATE_PRECISIONS,
  type AssetCategory,
  type AssetStatus,
  type ConsumableRole,
  type DatePrecision,
} from "@/db/schema";
import { Button, Checkbox, Field, IconButton, Input, Panel, Select, Textarea } from "@/ui";
import { ASSET_STATUS_LABEL, CATEGORY_LABEL, CONSUMABLE_ROLE_LABEL } from "@/features/assets/labels";
import {
  INSTALLATION_MONTHS,
  installationDateLabel,
  readInstallationDate,
  startInstallationDate,
  switchInstallationDate,
  type StoredInstallationDate,
} from "@/features/assets/installationDate";
import { readPrice, readRowQuantity } from "@/features/inventory/units";
import { useAction } from "@/features/settings/actionClient";
import { confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { createdEquipmentHubHref, equipmentDirectoryHref, equipmentImportHref } from "./new/links";
import { EquipmentDraftAttachment, submitNewEquipment, type EquipmentDraftFile, type EquipmentSubmission } from "@/features/assets/EquipmentDraftFile";
import type { ReportedProduct } from "@/server/queries/assets/haProduct";
import { updateEquipment } from "@/server/actions/assets/equipment";

const NONE = "__none";

export interface Option {
  value: string;
  label: string;
  hint?: string;
}

export interface EquipmentFormInitial {
  assetId?: string;
  followsDeviceName?: boolean;
  name: string;
  category: AssetCategory;
  manufacturer: string;
  modelName: string;
  serialNumber: string;
  productCode: string;
  locationId: string;
  parentAssetId: string;
  isVirtual: boolean;
  status: AssetStatus;
  installedOn: string;
  installedOnPrecision: DatePrecision | "";
  purchasePrice: string;
  currency: string;
  warrantyUntil: string;
  expectedLifeYears: string;
  notes: string;
  consumables: { partId: string; role: ConsumableRole; qty: string }[];
  systemIds: string[];
}

const identifierFields = ["manufacturer", "modelName", "serialNumber"] as const;
type IdentifierField = typeof identifierFields[number];
type EquipmentLocation = { locationId: string | null; isVirtual: boolean };
type Identifiers = Record<IdentifierField, string | null>;
type EditorValues = EquipmentFormInitial & { expectedIdentifiers: Identifiers; identifierConflicts: Partial<Identifiers> };

function identifierChange(value: string, expected: string | null): string | null | undefined {
  if (value === (expected ?? "")) return undefined;
  const next = value.trim() || null;
  return next === expected ? undefined : next;
}

function readIdentifierConflict(details: unknown): Identifiers | null {
  if (!details || typeof details !== "object" || !("modelName" in details) || !("serialNumber" in details) ||
    !(typeof details.modelName === "string" || details.modelName === null) ||
    !(typeof details.serialNumber === "string" || details.serialNumber === null)) return null;
  if (!("manufacturer" in details) || !(typeof details.manufacturer === "string" || details.manufacturer === null)) return null;
  return { manufacturer: details.manufacturer, modelName: details.modelName, serialNumber: details.serialNumber };
}

function reviewIdentifiers(form: EditorValues, current: Identifiers): EditorValues {
  const next: EditorValues = { ...form, expectedIdentifiers: { ...form.expectedIdentifiers }, identifierConflicts: {} };
  for (const field of identifierFields) {
    const expected = form.expectedIdentifiers[field];
    const change = identifierChange(form[field], expected);
    if (change === undefined || change === current[field]) {
      next[field] = current[field] ?? "";
      next.expectedIdentifiers[field] = current[field];
    } else if (current[field] !== expected) {
      next.identifierConflicts[field] = current[field];
    }
  }
  return next;
}

export const EMPTY_EQUIPMENT: EquipmentFormInitial = {
  name: "",
  category: "appliance",
  manufacturer: "",
  modelName: "",
  serialNumber: "",
  productCode: "",
  locationId: "",
  parentAssetId: "",
  isVirtual: false,
  status: "installed",
  installedOn: "",
  installedOnPrecision: "",
  purchasePrice: "",
  currency: "EUR",
  warrantyUntil: "",
  expectedLifeYears: "",
  notes: "",
  consumables: [],
  systemIds: [],
};

const DATE_PRECISION_LABEL: Record<DatePrecision, string> = {
  exact: "Exact date",
  month: "Month and year",
  year: "Year only",
  unknown: "Unknown",
};

/**
 * The equipment form, for a new unit and for editing one.
 *
 * Two things it is deliberate about:
 *  - **The install date carries its own precision.** "Some time in 2019" is real information and
 *    is different from "12 March 2019"; forcing a made-up day would be fabricating history
 *    (AGENTS.md rule 6), so the precision is a field rather than a guess.
 *  - **There is no separate "where to find it" field**, because there is no column for one. The
 *    notes field asks for both and says so; close-up photos live on the unit's page.
 */
export function EquipmentForm({
  initial,
  locations,
  parents,
  parts,
  systems,
  mappedLocation,
  onDiscard,
  onSaved,
  directCreate = false,
  createLocationId,
  createAccountId,
  reported,
}: {
  initial: EquipmentFormInitial;
  locations: readonly Option[];
  parents: readonly Option[];
  parts: readonly Option[];
  systems: readonly Option[];
  reported?: ReportedProduct;
  mappedLocation?: { name: string; levelOnly: boolean } | null;
  directCreate?: boolean;
  createLocationId?: string;
  createAccountId?: string;
  onDiscard?: () => void;
  onSaved?: (updatedAtMs: number) => void;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const additionalDetails = useRef<HTMLDetailsElement>(null);
  const notesDetails = useRef<HTMLDetailsElement>(null);
  const editing = initial.assetId !== undefined;
  const [form, setForm] = useState<EditorValues>(() => ({
    ...initial,
    locationId: !editing && createLocationId ? createLocationId : initial.locationId,
    expectedIdentifiers: { manufacturer: initial.manufacturer || null, modelName: initial.modelName || null, serialNumber: initial.serialNumber || null },
    identifierConflicts: {},
  }));
  const [savedName, setSavedName] = useState(initial.name);
  const [newName, setNewName] = useState<string | null>(null);
  const [savedCategory, setSavedCategory] = useState(initial.category);
  const [categoryConflict, setCategoryConflict] = useState<AssetCategory | null>(null);
  const [savedLocation, setSavedLocation] = useState<EquipmentLocation>(() => ({
    locationId: initial.locationId || null, isVirtual: initial.isVirtual,
  }));
  const [locationConflict, setLocationConflict] = useState<EquipmentLocation | null>(null);
  const locationAlert = useRef<HTMLDivElement>(null);
  const [openedStatus] = useState(initial.status);
  const [savedNotes, setSavedNotes] = useState<string | null>(initial.notes || null);
  const [notesConflict, setNotesConflict] = useState<{ current: string | null } | null>(null);
  const [statusConflict, setStatusConflict] = useState<{ current?: AssetStatus; accepted: boolean } | null>(null);
  const [savedInstallation, setSavedInstallation] = useState(() => ({
    installedOn: initial.installedOn || null,
    installedOnPrecision: initial.installedOnPrecision || null,
  }));
  const [installation, setInstallation] = useState(() => startInstallationDate(savedInstallation));
  const installationDate = readInstallationDate(installation, savedInstallation);
  const [installationConflict, setInstallationConflict] = useState<StoredInstallationDate | null>(null);
  const updateWithConflicts = useCallback(async (input: Parameters<typeof updateEquipment>[0]) => {
    const result = await updateEquipment(input);
    if (!result.ok && result.error === "installation_date_changed") {
      setInstallationConflict(installationDateConflictDetails(result.details));
    } else if (!result.ok && result.error === "equipment_status_changed") {
      const details = result.details;
      const current = details && typeof details === "object" && "status" in details
        ? ASSET_STATUSES.find(status => status === details.status) : undefined;
      setStatusConflict({ current, accepted: false });
    } else if (!result.ok && result.error === "equipment_identifiers_changed") {
      const current = readIdentifierConflict(result.details);
      if (current) setForm(draft => reviewIdentifiers(draft, current));
    } else if (!result.ok && result.error === "equipment_category_changed") {
      const current = result.details;
      if (current && typeof current === "object" && "category" in current) {
        setCategoryConflict(ASSET_CATEGORIES.find((category) => category === current.category) ?? null);
      }
    } else if (!result.ok && result.error === "equipment_location_changed") {
      const current = result.details;
      if (current && typeof current === "object" && "isVirtual" in current && typeof current.isVirtual === "boolean" &&
        "locationId" in current && (typeof current.locationId === "string" || current.locationId === null)) {
        setLocationConflict({ locationId: current.locationId, isVirtual: current.isVirtual });
      }
    } else if (!result.ok && result.error === "equipment_name_changed") {
      const current = result.details;
      if (current && typeof current === "object" && "name" in current && typeof current.name === "string") {
        setNewName(current.name);
      }
    } else if (!result.ok && result.error === "equipment_notes_changed") {
      const details = result.details;
      if (details && typeof details === "object" && "notes" in details &&
          (typeof details.notes === "string" || details.notes === null)) {
        setNotesConflict({ current: details.notes });
      }
    }
    return result;
  }, []);

  const [attachment, setAttachment] = useState<EquipmentDraftFile | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [conflictingSave, setConflictingSave] = useState<string | null>(null);
  const [savedWhileAway, setSavedWhileAway] = useState<{ id: string; name: string } | null>(null);
  const submitted = useRef<EquipmentSubmission | null>(null);
  const inFlight = useRef(false);
  const sendDraft = useCallback(async (input: EquipmentSubmission) => {
    try {
      const result = await submitNewEquipment(input);
      if (!result.ok && result.error === "equipment_draft_changed" && result.details && typeof result.details === "object"
          && "assetId" in result.details && typeof result.details.assetId === "string") setConflictingSave(result.details.assetId);
      if (!result.ok && result.error === "internal") setConfirming(true);
      else if (result.ok || !["unauthorized", "equipment_account_changed"].includes(result.error)) setConfirming(false);
      return result;
    } catch (error) {
      setConfirming(true);
      throw error;
    } finally { inFlight.current = false; }
  }, []);
  const create = useAction(sendDraft, {
    backgroundRequest: attachment !== null,
    showErrorToast: false,
    messages: {
      equipment_account_changed: "Sign back into the account that started this equipment record.",
      equipment_location_unavailable: "This location is no longer available. Choose where to keep the equipment.",
      equipment_details_unavailable: "One of the selected equipment, supplies or systems is no longer available. Review Additional details before saving.",
      equipment_file_type_invalid: "Choose an image for a nameplate photo, or a PDF or image for a manual.",
      equipment_draft_changed: "This draft previously saved different equipment details.",
      upload_too_large: "The attachment is too large. Choose a smaller file or remove the selection.",
      equipment_save_failed: "Could not save this equipment. Review the selected file and try again.",
    },
    onSuccess: (data) => {
      const current = new URL(window.location.href);
      const uploaded = Boolean(submitted.current?.attachment);
      if (current.pathname !== "/equipment/new" || current.searchParams.get("location") !== (createLocationId ?? null)
          || !formRef.current?.isConnected || formRef.current.closest("[inert],[hidden]")) {
        // A slow upload may finish after Close parked this sheet. Leave the member on their chosen screen.
        setSavedWhileAway({ id: data.assetId, name: submitted.current?.equipment.name ?? "Equipment" });
        setAttachment(null);
        setForm({ ...EMPTY_EQUIPMENT, locationId: createLocationId ?? "", expectedIdentifiers: { manufacturer: null, modelName: null, serialNumber: null }, identifierConflicts: {} });
        setInstallation(startInstallationDate({ installedOn: null, installedOnPrecision: null }));
        submitted.current = null;
        if (uploaded && current.pathname === "/equipment") router.refresh();
        return;
      }
      if (directCreate) router.replace(createdEquipmentHubHref(data.assetId, createLocationId), { scroll: false });
      else router.push(`/equipment/${data.assetId}`);
      // A Route Handler cannot invalidate the browser’s retained equipment directory.
      if (uploaded) router.refresh();
    },
  });
  const update = useAction(updateWithConflicts, {
    successTitle: "Equipment saved",
    messages: {
      installation_date_changed: "The installation date changed while you were editing. Review the latest date and try again.",
      equipment_status_changed: "The service status changed while you were editing. Review it before saving your other details.",
      equipment_name_changed: "The name also changed elsewhere. Choose the name to keep.",
      equipment_category_changed: "The category changed elsewhere. Choose which category to save.",
      equipment_location_changed: "The location or equipment type changed elsewhere. Choose which details to keep.",
      equipment_notes_changed: "The note changed while you were editing. Choose which note to save.",
      equipment_identifiers_changed: "Equipment identification changed while you were editing. Review the saved values before saving your changes.",
    },
    onSuccess: (data) => { if (onSaved) onSaved(data.updatedAtMs); else router.refresh(); },
  });
  const call = editing ? update : create;

  const discard = (): void => {
    if (onDiscard) {
      if (confirmDiscardEdits(formRef.current)) onDiscard();
    } else if (editing) router.replace(`/equipment/${initial.assetId}`, { scroll: false });
    else if (directCreate) router.replace(equipmentDirectoryHref(createLocationId), { scroll: false });
    else router.back();
  };

  const set = <K extends keyof EquipmentFormInitial>(
    key: K,
    value: EquipmentFormInitial[K],
  ): void => setForm((current) => ({ ...current, [key]: value }));

  const price = readPrice(form.purchasePrice);

  // Consumables are saved with the unit, as one list. A row that cannot be read blocks the save
  // rather than being filtered out of it — dropping it created the unit without that consumable
  // and reported success.
  const consumableErrors = form.consumables.map((line) => ({
    part: line.partId === "" ? "Choose an item." : null,
    qty: readRowQuantity(line.qty).error,
  }));
  const consumablesIncomplete =
    !editing && consumableErrors.some((entry) => entry.part !== null || entry.qty !== null);

  const invalidAdditionalInput = price.error !== null || consumablesIncomplete ||
    installationDate.error !== null || installationConflict !== null || statusConflict?.accepted === false || notesConflict !== null ||
    identifierFields.some(field => form.identifierConflicts[field] !== undefined);
  const additionalError = invalidAdditionalInput ||
    Object.keys(call.fieldErrors).some((field) => !["name", "category", "locationId"].includes(field));
  useEffect(() => {
    if (additionalError && additionalDetails.current) additionalDetails.current.open = true;
  }, [additionalError, call.fieldErrors]);

  useEffect(() => {
    if (notesConflict && notesDetails.current) notesDetails.current.open = true;
  }, [notesConflict]);

  useEffect(() => {
    if (locationConflict) locationAlert.current?.focus();
  }, [locationConflict]);

  const submit = (): void => {
    if (inFlight.current || conflictingSave || newName !== null || categoryConflict !== null || locationConflict) return;
    if (!editing && confirming && submitted.current) {
      inFlight.current = true;
      create.run(submitted.current);
      return;
    }
    if (invalidAdditionalInput || installationDate.value === null) return;
    const base = {
      name: form.name,
      category: form.category,
      productCode: form.productCode,
      locationId: form.locationId === "" ? null : form.locationId,
      parentAssetId: form.parentAssetId === "" ? null : form.parentAssetId,
      isVirtual: form.isVirtual,
      purchasePriceCents: price.cents,
      currency: form.currency === "" ? null : form.currency.toUpperCase(),
      warrantyUntil: form.warrantyUntil === "" ? null : form.warrantyUntil,
      expectedLifeYears:
        form.expectedLifeYears === "" ? null : Number.parseInt(form.expectedLifeYears, 10),
    };

    if (editing) {
      const manufacturer = identifierChange(form.manufacturer, form.expectedIdentifiers.manufacturer);
      const modelName = identifierChange(form.modelName, form.expectedIdentifiers.modelName);
      const serialNumber = identifierChange(form.serialNumber, form.expectedIdentifiers.serialNumber);
      update.run({
        ...base,
        ...(installationDate.value === savedInstallation ? {} : installationDate.value),
        assetId: initial.assetId!,
        expectedInstallationDate: savedInstallation,
        expectedStatus: openedStatus,
        expectedIdentifiers: form.expectedIdentifiers,
        ...(manufacturer === undefined ? {} : { manufacturer }),
        ...(modelName === undefined ? {} : { modelName }),
        ...(serialNumber === undefined ? {} : { serialNumber }),
        expectedName: savedName,
        expectedCategory: savedCategory,
        expectedLocation: savedLocation,
        expectedNotes: savedNotes,
        ...(form.notes === (savedNotes ?? "") ? {} : { notes: form.notes }),
        ...(openedStatus === "planned" && form.status === "installed" && !statusConflict ? { status: "installed" } : {}),
      });
      return;
    }
    if (!createAccountId) return;
    const equipment = {
      ...base,
      manufacturer: form.manufacturer,
      modelName: form.modelName,
      serialNumber: form.serialNumber,
      ...installationDate.value,
      status: form.status,
      notes: form.notes,
      requestId: create.idempotencyKey, expectedAccountId: createAccountId,
      consumables: form.consumables.flatMap((line) => {
        const { qtyMilli } = readRowQuantity(line.qty);
        if (line.partId === "" || qtyMilli === null) return [];
        return [{ partId: line.partId, role: line.role, qtyMilli }];
      }),
      systemIds: form.systemIds,
      haEntityLinks: [],
    };
    submitted.current = { equipment, attachment };
    inFlight.current = true;
    create.run(submitted.current);
  };

  const fieldError = (name: string): string | undefined => call.fieldErrors[name]?.[0];

  const mapChoice = mappedLocation
    ? `${mappedLocation.levelOnly ? "Use map level" : "Use room from House"} · ${mappedLocation.name}`
    : "No location";
  function locationLabel({ isVirtual, locationId }: EquipmentLocation) {
    if (isVirtual) return "Software · No location";
    if (!locationId) return `Hardware · ${mapChoice}`;
    const option = locations.find(row => row.value === locationId);
    return option ? [option.label, option.hint].filter(Boolean).join(" · ") : "Location outside this list";
  }
  function resolveLocation(useSaved: boolean) {
    if (!locationConflict) return;
    if (useSaved) setForm(draft => ({
      ...draft, locationId: locationConflict.locationId ?? "", isVirtual: locationConflict.isVirtual,
    }));
    setSavedLocation(locationConflict);
    setLocationConflict(null);
    update.reset();
  }

  const serviceStatus = (
    <Field label="Service status" error={fieldError("status")}
      help={editing ? "Choose In service once the unit is installed or in use." : "Choose Planned for equipment awaiting installation."}>
      {({ id, describedBy, invalid }) => (
        <Select id={id} describedBy={describedBy} invalid={invalid} value={form.status}
          onValueChange={value => set("status", value === "planned" ? "planned" : "installed")}
          options={[
            { value: "installed", label: ASSET_STATUS_LABEL.installed },
            { value: "planned", label: ASSET_STATUS_LABEL.planned },
          ]} />
      )}
    </Field>
  );

  const basics = (
    <>
      <Field
        label="Name"
        required
        error={fieldError("name")}
        help={initial.followsDeviceName
          ? "This name follows Home Assistant. Type your own to keep it here."
          : editing ? "Use a name you’ll recognize, like “Bedroom smoke alarm”." : undefined}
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
          />
        )}
      </Field>

      {newName !== null && <div role="alert" className="space-y-2 rounded border border-line p-3 text-sm sm:col-span-2">
        <p className="[overflow-wrap:anywhere]">The saved name is now <strong>{newName}</strong>.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" onClick={() => {
            set("name", newName); setSavedName(newName); setNewName(null);
          }}>Use saved name</Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => {
            setSavedName(newName); setNewName(null);
          }}>Keep my name</Button>
        </div>
      </div>}

      {categoryConflict !== null && (
        <div role="alert" className="space-y-2 rounded border border-line p-3 text-sm sm:col-span-2">
          <p>Someone changed the category to <strong>{CATEGORY_LABEL[categoryConflict]}</strong>.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => {
              set("category", categoryConflict);
              setSavedCategory(categoryConflict);
              setCategoryConflict(null);
            }}>Use saved category</Button>
            <Button size="sm" onClick={() => {
              setSavedCategory(categoryConflict);
              setCategoryConflict(null);
            }}>Keep my category</Button>
          </div>
        </div>
      )}

      <Field label="Category" required error={fieldError("category")}>
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            required
            describedBy={describedBy}
            invalid={invalid}
            value={form.category}
            onValueChange={(value) => set("category", value as AssetCategory)}
            options={ASSET_CATEGORIES.map((category) => ({
              value: category,
              label: CATEGORY_LABEL[category],
            }))}
          />
        )}
      </Field>

      <Field
        label="Location"
        error={fieldError("locationId")}
        help={
          form.isVirtual
            ? "A software unit has no room, so this is disabled."
            : mappedLocation ? "Choose a room or zone here to override the map location in the directory." : "Choose a room or zone if you know it."
        }
      >
        {({ id, describedBy, invalid }) => (
          <Select
            id={id}
            describedBy={describedBy}
            invalid={invalid}
            disabled={form.isVirtual}
            value={form.locationId === "" ? NONE : form.locationId}
            onValueChange={(value) => set("locationId", value === NONE ? "" : value)}
            options={[{ value: NONE, label: form.isVirtual ? "No location" : mapChoice }, ...locations]}
          />
        )}
      </Field>
      {locationConflict && (
        <div ref={locationAlert} tabIndex={-1} role="alert"
          className="scroll-mt-24 space-y-2 rounded border border-line p-3 text-sm [overflow-wrap:anywhere] sm:col-span-2">
          <p>Someone changed the location or equipment type.</p>
          <p>Saved · <strong>{locationLabel(locationConflict)}</strong></p>
          <p>Yours · <strong>{locationLabel(form)}</strong></p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={() => resolveLocation(true)}>Use saved location</Button>
            <Button type="button" size="sm" onClick={() => resolveLocation(false)}>Keep my location</Button>
          </div>
        </div>
      )}
    </>
  );

  const actions = (
    <>
      <Button type="submit" variant="primary" loading={call.pending} disabled={invalidAdditionalInput || newName !== null || categoryConflict !== null || locationConflict !== null || Boolean(conflictingSave)}>
        {editing ? "Save changes" : confirming ? "Confirm equipment save" : "Add the equipment"}
      </Button>
      <Button
        data-discard-editor={onDiscard ? undefined : true}
        type="button"
        variant="ghost"
        onClick={discard}
        disabled={call.pending || confirming}
      >
        {editing ? "Discard changes" : "Cancel"}
      </Button>
    </>
  );

  const resolveNote = (keepCurrent: boolean) => {
    if (!notesConflict) return;
    if (keepCurrent) set("notes", notesConflict.current ?? "");
    setSavedNotes(notesConflict.current);
    setNotesConflict(null);
    update.reset();
  };

  const resolveIdentifier = (field: IdentifierField, keepSaved: boolean) => {
    setForm(draft => {
      const current = draft.identifierConflicts[field];
      if (current === undefined) return draft;
      const conflicts = { ...draft.identifierConflicts };
      delete conflicts[field];
      return {
        ...draft,
        [field]: keepSaved ? current ?? "" : draft[field],
        expectedIdentifiers: { ...draft.expectedIdentifiers, [field]: current },
        identifierConflicts: conflicts,
      };
    });
    if (identifierFields.every(key => key === field || form.identifierConflicts[key] === undefined)) update.reset();
  };

  const notes = (
    <Panel title="Notes and how to find it">
      <Field
        label="Notes"
        hideLabel
        help="Include how to reach it: “behind the sauna wall panel, second screw from the left”. Close-up photos go on the unit's own page."
      >
        {({ id, describedBy }) => (
          <Textarea
            id={id}
            aria-label="Notes about this unit and how to find it"
            aria-describedby={describedBy}
            rows={5}
            value={form.notes}
            onChange={(event) => set("notes", event.target.value)}
          />
        )}
      </Field>
      {notesConflict && (
        <div className="mt-3 space-y-2 rounded-md border border-line p-3">
          <p className="text-sm font-medium">Current saved note</p>
          <p className="whitespace-pre-wrap break-words text-sm text-ink-2">{notesConflict.current || "No note recorded."}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => resolveNote(true)}>Keep current note</Button>
            <Button type="button" variant="secondary" size="sm" onClick={() => resolveNote(false)}>Use my edited note</Button>
          </div>
        </div>
      )}
    </Panel>
  );

  // Show live values without copying them when unrelated fields are saved. The optional
  // shortcut is a draft edit. Never replace typed text or a user's deliberate deletion.
  const consistent = (["manufacturer", "modelName"] as const).every(field => {
    const source = reported?.[field] ?? initial[field];
    return !source || !form[field] || source.trim().toLowerCase() === form[field].trim().toLowerCase();
  });
  const offered = editing && consistent && reported ? identifierFields.filter(field =>
    !form[field] && !form.expectedIdentifiers[field] && reported[field] && form.identifierConflicts[field] === undefined
  ) : [];
  const detailFields = (
    <>
      <Panel title={editing ? "What it is" : "Identification"}>
        <div className="grid gap-4 sm:grid-cols-2">
          {editing ? basics : null}

          {reported && offered.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-surface-2 p-3 sm:col-span-2">
              <div className="min-w-0 flex-1 text-sm wrap-anywhere">
                <p className="font-medium">From Home Assistant</p>
                <p>{offered.map(field => field === "serialNumber" ? `Serial ${reported[field]}` : reported[field]).join(" · ")}</p>
                <p className="text-xs text-ink-2">Already visible on Overview. Save a copy here to keep it if the device disconnects.</p>
              </div>
              <Button type="button" size="sm" variant="secondary" onClick={() => {
                if (formRef.current) markEditorDirty(formRef.current);
                setForm(previous => {
                  const draft = { ...previous };
                  for (const field of offered) if (!draft[field]) draft[field] = reported[field]!;
                  return draft;
                });
              }}>Fill empty fields</Button>
            </div>
          )}

          {identifierFields.map(field => {
            const serial = field === "serialNumber";
            const label = serial ? "Serial number" : field === "manufacturer" ? "Manufacturer" : "Model";
            const current = form.identifierConflicts[field];
            return <Field key={field} label={label} error={fieldError(field)}
              help={serial ? "On the nameplate. Worth a photo as well." : undefined}>
              {({ id, describedBy, invalid }) => <>
                <Input id={id} aria-describedby={[describedBy, current !== undefined ? `${id}-saved` : undefined].filter(Boolean).join(" ") || undefined}
                  aria-invalid={invalid || current !== undefined || undefined} className={serial ? "font-mono" : undefined} value={form[field]}
                  onChange={event => set(field, event.target.value)} />
                {current !== undefined && <div className="space-y-2 rounded-md border border-line p-3">
                  <p id={`${id}-saved`} className="break-words text-sm">Saved {label.toLowerCase()} · {current || "None recorded"}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => resolveIdentifier(field, true)}>Keep saved {label.toLowerCase()}</Button>
                    <Button size="sm" onClick={() => resolveIdentifier(field, false)}>
                      {form[field].trim() ? "Use my " : "Clear "}{label.toLowerCase()}
                    </Button>
                  </div>
                </div>}
              </>}
            </Field>;
          })}

          <Field label="Product code">
            {({ id }) => (
              <Input
                id={id}
                className="font-mono"
                value={form.productCode}
                onChange={(event) => set("productCode", event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Part of"
            help="For a sub-component: the compressor inside the heat pump, the pump inside the boiler."
          >
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={form.parentAssetId === "" ? NONE : form.parentAssetId}
                onValueChange={(value) => set("parentAssetId", value === NONE ? "" : value)}
                options={[{ value: NONE, label: "Nothing — it stands alone" }, ...parents]}
              />
            )}
          </Field>

          <div className="sm:col-span-2">
            <Checkbox
              checked={form.isVirtual}
              onCheckedChange={(checked) => {
                const next = checked === true;
                setForm((current) => ({
                  ...current,
                  isVirtual: next,
                  locationId: next ? "" : current.locationId,
                }));
              }}
              label="This is software, not hardware"
              hint="Home Assistant calls an integration a “device”. It is a real thing to maintain, but it is not in a room."
            />
          </div>
        </div>
      </Panel>

      <Panel title={editing ? "Its history and its life" : "Purchase and installation"}>
        <div className="grid gap-4 sm:grid-cols-2">
          {(!editing || (openedStatus === "planned" && !statusConflict)) && serviceStatus}
          {statusConflict && (
            <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
              <p className="text-sm text-ink-2">
                {statusConflict.current ? `Current service status · ${ASSET_STATUS_LABEL[statusConflict.current]}` : "The service status changed."}
              </p>
              {!statusConflict.accepted && (
                <Button type="button" variant="secondary" size="sm" onClick={() => {
                  setStatusConflict({ ...statusConflict, accepted: true });
                  update.reset();
                }}>Keep current status</Button>
              )}
            </div>
          )}
          <Field
            label="Installation date"
            help={savedInstallation.installedOn && installationDate.value?.installedOn === null
              ? "Saving will clear the existing installation date."
              : "Record as much as you know."}
            error={fieldError("installedOnPrecision")}
          >
            {({ id, describedBy, invalid }) => (
              <Select
                id={id}
                describedBy={describedBy}
                invalid={invalid}
                value={installation.mode || NONE}
                onValueChange={(value) => setInstallation((current) =>
                  switchInstallationDate(current, value === NONE ? "" : value as DatePrecision),
                )}
                options={[
                  { value: NONE, label: "Not recorded" },
                  ...DATE_PRECISIONS.map((precision) => ({
                    value: precision,
                    label: DATE_PRECISION_LABEL[precision],
                  })),
                ]}
              />
            )}
          </Field>

          {installation.mode === "exact" ? (
            <Field label="Installed on" error={installationDate.error ?? fieldError("installedOn")}>
              {({ id, describedBy, invalid }) => (
                <Input
                  id={id}
                  type="date"
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  value={installation.exact ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    setInstallation((current) => ({ ...current, exact: value }));
                  }}
                />
              )}
            </Field>
          ) : null}
          {installation.mode === "month" ? (
            <Field label="Installation month">
              {({ id }) => (
                <Select
                  id={id}
                  value={installation.month?.month ?? ""}
                  placeholder="Choose a month…"
                  onValueChange={(month) => setInstallation((current) => ({
                    ...current,
                    month: { year: current.month?.year ?? "", month },
                  }))}
                  options={INSTALLATION_MONTHS.map((label, index) => ({
                    label,
                    value: String(index + 1).padStart(2, "0"),
                  }))}
                />
              )}
            </Field>
          ) : null}
          {installation.mode === "month" || installation.mode === "year" ? (
            <Field label="Installation year" error={installationDate.error ?? fieldError("installedOn")}>
              {({ id, describedBy, invalid }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  inputMode="numeric"
                  maxLength={4}
                  value={(installation.mode === "month" ? installation.month?.year : installation.year) ?? ""}
                  onChange={(event) => {
                    const year = event.target.value;
                    setInstallation((current) => current.mode === "month"
                      ? { ...current, month: { year, month: current.month?.month ?? "" } }
                      : { ...current, year });
                  }}
                />
              )}
            </Field>
          ) : null}

          <Field
            label="Purchase price"
            help="Per unit, at purchase."
            error={price.error ?? fieldError("purchasePriceCents")}
          >
            {({ id, describedBy, invalid, errorId }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-errormessage={errorId}
                inputMode="decimal"
                value={form.purchasePrice}
                onChange={(event) => set("purchasePrice", event.target.value)}
                trailing={<span className="text-xs text-ink-3">{form.currency || "EUR"}</span>}
              />
            )}
          </Field>

          <Field label="Currency" error={fieldError("currency")}>
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                maxLength={3}
                className="font-mono uppercase"
                value={form.currency}
                onChange={(event) => set("currency", event.target.value)}
              />
            )}
          </Field>

          {installationConflict ? (
            <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
              <p className="text-sm text-overdue">
                Latest installation date: {installationDateLabel(installationConflict)}
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSavedInstallation(installationConflict);
                  setInstallation(startInstallationDate(installationConflict));
                  setInstallationConflict(null);
                  update.reset();
                }}
              >
                Use latest date
              </Button>
            </div>
          ) : null}

          <Field label="Warranty until">
            {({ id }) => (
              <Input
                id={id}
                type="date"
                value={form.warrantyUntil}
                onChange={(event) => set("warrantyUntil", event.target.value)}
              />
            )}
          </Field>

          <Field
            label="Expected life"
            help="Years. Used for planning, never to close a task."
            error={fieldError("expectedLifeYears")}
          >
            {({ id, describedBy, invalid }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                inputMode="numeric"
                value={form.expectedLifeYears}
                onChange={(event) => set("expectedLifeYears", event.target.value)}
                trailing={<span className="text-xs text-ink-3">years</span>}
              />
            )}
          </Field>
        </div>
      </Panel>

      {editing ? null : (
        <Panel
          title="What it consumes"
          subtitle="Batteries, filters, bags, belts, lamps, fluid. This is what pre-fills a task's materials and feeds the shopping list."
        >
          <div className="flex flex-col gap-3">
            {parts.length === 0 ? (
              <p className="text-sm text-ink-3">
                No supplies are tracked yet. Add the item under Supplies first, then come back — or
                add it here later.
              </p>
            ) : null}
            {form.consumables.map((line, index) => (
              <div key={index} className="flex flex-wrap items-end gap-2">
                <Field
                  label="Item"
                  className="min-w-44 flex-1"
                  hideLabel={index > 0}
                  error={consumableErrors[index]?.part ?? undefined}
                >
                  {({ id, describedBy, invalid }) => (
                    <Select
                      id={id}
                      describedBy={describedBy}
                      invalid={invalid}
                      ariaLabel="Item this equipment consumes"
                      value={line.partId}
                      onValueChange={(value) =>
                        setForm((current) => ({
                          ...current,
                          consumables: current.consumables.map((entry, i) =>
                            i === index ? { ...entry, partId: value } : entry,
                          ),
                        }))
                      }
                      placeholder="Choose an item…"
                      options={parts}
                    />
                  )}
                </Field>
                <Field label="As" className="w-40" hideLabel={index > 0}>
                  {({ id }) => (
                    <Select
                      id={id}
                      ariaLabel="What role it plays"
                      value={line.role}
                      onValueChange={(value) =>
                        setForm((current) => ({
                          ...current,
                          consumables: current.consumables.map((entry, i) =>
                            i === index ? { ...entry, role: value as ConsumableRole } : entry,
                          ),
                        }))
                      }
                      options={CONSUMABLE_ROLES.map((role) => ({
                        value: role,
                        label: CONSUMABLE_ROLE_LABEL[role],
                      }))}
                    />
                  )}
                </Field>
                <Field
                  label="How many"
                  className="w-24"
                  hideLabel={index > 0}
                  error={consumableErrors[index]?.qty ?? undefined}
                >
                  {({ id, describedBy, invalid, errorId }) => (
                    <Input
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid || undefined}
                      aria-errormessage={errorId}
                      aria-label="How many it takes"
                      inputMode="decimal"
                      value={line.qty}
                      onChange={(event) =>
                        setForm((current) => ({
                          ...current,
                          consumables: current.consumables.map((entry, i) =>
                            i === index ? { ...entry, qty: event.target.value } : entry,
                          ),
                        }))
                      }
                    />
                  )}
                </Field>
                <IconButton
                  label="Remove this line"
                  variant="ghost"
                  icon={<Trash2 aria-hidden="true" />}
                  onClick={() => {
                    setForm((current) => ({
                      ...current,
                      consumables: current.consumables.filter((_, i) => i !== index),
                    }));
                    if (formRef.current) markEditorDirty(formRef.current);
                  }}
                />
              </div>
            ))}
            {parts.length === 0 ? null : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<Plus aria-hidden="true" />}
                onClick={() => {
                  setForm((current) => ({
                    ...current,
                    consumables: [
                      ...current.consumables,
                      { partId: "", role: "battery", qty: "1" },
                    ],
                  }));
                  if (formRef.current) markEditorDirty(formRef.current);
                }}
              >
                Add a consumable
              </Button>
            )}
          </div>
        </Panel>
      )}

      {editing || systems.length === 0 ? null : (
        <Panel
          title="Systems it belongs to"
          subtitle="A system spans rooms: ventilation, water, electrical, network."
        >
          <div className="flex flex-col gap-2">
            {systems.map((system) => (
              <Checkbox
                key={system.value}
                checked={form.systemIds.includes(system.value)}
                onCheckedChange={(checked) =>
                  setForm((current) => ({
                    ...current,
                    systemIds:
                      checked === true
                        ? [...current.systemIds, system.value]
                        : current.systemIds.filter((id) => id !== system.value),
                  }))
                }
                label={system.label}
                hint={system.hint}
              />
            ))}
          </div>
        </Panel>
      )}

      {editing ? (
        <details ref={notesDetails} open>
          <summary className="cursor-pointer py-2 font-medium">Notes and how to find it (optional)</summary>
          {notes}
        </details>
      ) : notes}
    </>
  );

  return (
    <form ref={formRef} data-unsaved
      className="flex flex-col gap-5"
      onInvalidCapture={(event) => {
        const details = additionalDetails.current;
        if (event.target instanceof Node && details?.contains(event.target)) details.open = true;
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {!editing && !create.pending && !confirming && <Link
        href={equipmentImportHref(form.locationId)}
        className="inline-flex w-fit items-center gap-2 text-sm text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
      >
        <Radio aria-hidden="true" className="size-4" />
        Import from Home Assistant
      </Link>}
      {savedWhileAway && <p role="status" className="text-sm">Equipment added · <Link href={`/equipment/${savedWhileAway.id}`}
        className="text-accent-text underline">{savedWhileAway.name}</Link></p>}
      <fieldset disabled={!editing && (create.pending || confirming)} className="contents">
      {editing ? (
        <div role="group" aria-label="Equipment form actions" className="sticky top-0 z-20 -mx-4 flex flex-wrap items-center gap-2 border-b border-line bg-surface/95 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
          {actions}
        </div>
      ) : (
        <Panel>
          <div className="grid gap-4 sm:grid-cols-2">{basics}</div>
        </Panel>
      )}
      {!editing && <EquipmentDraftAttachment value={attachment} showError={Boolean(attachment && create.error && !confirming)} onChange={choice => {
        setAttachment(choice);
        if (formRef.current) markEditorDirty(formRef.current);
      }} />}
      {editing ? detailFields : (
        <details ref={additionalDetails} className="group rounded-lg border border-line">
          <summary className="cursor-pointer rounded-lg px-4 py-3 font-medium focus-visible:outline-2 focus-visible:outline-offset-2">
            Additional details <span className="font-normal text-ink-3">(optional)</span>
            <span className="mt-1 block text-xs font-normal text-ink-2 group-open:hidden">Service status · {ASSET_STATUS_LABEL[form.status]}</span>
            {additionalError ? <span className="ml-2 text-sm text-overdue">Needs attention</span> : null}
          </summary>
          <div className="flex flex-col gap-4 px-4 pb-4">
            {detailFields}
          </div>
        </details>
      )}

      </fieldset>
      {call.error === null ? null : (
        <p role="alert" className="text-sm font-medium text-overdue">
          {call.error}
          {conflictingSave && <> <Link href={`/equipment/${conflictingSave}`} className="text-accent-text underline">Open previously saved equipment</Link></>}
        </p>
      )}

      <div
        role={editing ? undefined : "group"}
        aria-label={editing ? undefined : "Equipment form actions"}
        className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-line bg-surface/95 py-3 backdrop-blur"
      >
        {actions}
      </div>
    </form>
  );
}

function installationDateConflictDetails(details: unknown): StoredInstallationDate | null {
  if (
    !details || typeof details !== "object" ||
    !("installedOn" in details) || !("installedOnPrecision" in details) ||
    (details.installedOn !== null && typeof details.installedOn !== "string")
  ) return null;
  const precision = DATE_PRECISIONS.find((value) => value === details.installedOnPrecision);
  if (!precision && details.installedOnPrecision !== null) return null;
  return { installedOn: details.installedOn, installedOnPrecision: precision ?? null };
}
