import "server-only";

import { createHash } from "node:crypto";
import { revalidatePath, type OperationActor } from "@/server/operations/core";
import { and, count, eq, inArray, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { asset, assetConsumable, assetHaLink, attachment, EQUIPMENT_CREATE_RECEIPT_PREFIX, EQUIPMENT_FROM_FILE_RECEIPT_PREFIX, idempotencyKey, location, maintenancePlan, part, system, systemAsset } from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { isWholeUnit } from "@/features/inventory/units";
import { maintenanceOccurrence } from "@/db/schema";
import { partCompatibility } from "@/db/schema";
import { isActiveMember } from "@/domain/memberAccess";
import { replaceAsset as replaceAssetDomain, retireEquipmentLinks } from "@/domain/assets";
import { writeAudit, type DomainContext } from "@/domain/inventory";
import { defineOperation as action } from "@/server/operations/core";
import { userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { HttpError } from "@/server/api/handler";
import { readNameplateUnit } from "@/server/queries/assets/nameplate";
import { linkEquipmentAttachment } from "@/server/files/linkEquipmentAttachment";
import { insertDeviceLink, insertEntityLink } from "@/server/actions/assets/linkWrites";
import {
  createAssetInput,
  equipmentDraftInput,
  type EquipmentDraft,
  createEquipmentFromFileInput,
  type CreateAssetInput,
  type ReplaceAssetFormInput,
  type UpdateAssetInput,
  replaceAssetInput,
  retireAssetInput,
  saveNameplateIdentifiersInput,
  setConsumablesInput,
  updateAssetInput,
} from "@/server/actions/assets/schemas";

/**
 * Equipment writes.
 *
 * The one that matters is `replaceEquipment`, and it is a thin wrapper by design: `replaceAsset`
 * in `@/domain/assets` writes both sides of `replaces`/`replaced_by`, repoints active plans,
 * retires the old HA links and raises the "link the new unit" alert — all in one transaction. Any
 * of that reimplemented here would be a second, subtly different version of a rule the tests
 * already cover.
 */

function revalidateEquipment(assetId?: string): void {
  revalidatePath("/equipment");
  revalidatePath("/equipment/systems");
  if (assetId !== undefined) revalidatePath(`/equipment/${assetId}`);
}

/**
 * `status IN ('removed','retired','lost')` requires `removed_on` (a code invariant, not a CHECK),
 * and this form has no field for it — so creating a unit that is already out of service is
 * refused. Create it in service and retire it, which records *when*.
 */
function assertCreatableStatus(status: string): void {
  if (status === "removed" || status === "retired" || status === "lost") {
    throw new ValidationError(
      "status_not_creatable",
      "add the unit as planned or in service, then retire it — that records the date it went out of service",
      { status },
    );
  }
}

function checkEquipmentLocation(tx: Db, input: { locationId?: string | null; isVirtual: boolean }): void {
  if (!input.locationId) return;
  if (input.isVirtual) throw new ValidationError("virtual_asset_has_location", "A software unit has no room.");
  if (!tx.select({ id: location.id }).from(location).where(eq(location.id, input.locationId)).get()) {
    throw new ValidationError("equipment_location_unavailable", "Choose another location or leave the location open.");
  }
}

type Consumable = CreateAssetInput["consumables"][number];
type SavedConsumable = typeof assetConsumable.$inferSelect;

/** Match the database's unique key. One supply can serve different roles on a unit. */
function byItemAndRole<T extends Consumable>(lines: readonly T[]) {
  const pairs = new Map<string, T>();
  for (const line of lines) {
    const key = `${line.role}:${line.partId}`;
    if (pairs.has(key)) {
      throw new ValidationError("duplicate_consumable", "Use one line per item and role.", {
        partId: line.partId, role: line.role,
      });
    }
    pairs.set(key, line);
  }
  return pairs;
}

function sameLine(saved: SavedConsumable | undefined, line: Consumable) {
  return saved !== undefined && saved.qtyMilli === line.qtyMilli &&
    (line.notes === undefined || saved.notes === line.notes);
}

function sameSet(saved: ReadonlyMap<string, SavedConsumable>, lines: ReadonlyMap<string, Consumable>) {
  if (saved.size !== lines.size) return false;
  for (const [key, line] of lines) {
    if (!sameLine(saved.get(key), line)) return false;
  }
  return true;
}

function checkConsumables(tx: Db, lines: ReadonlyMap<string, Consumable>, saved?: ReadonlyMap<string, SavedConsumable>) {
  if (!lines.size) return;
  const ids = [...lines.values()].map(line => line.partId);
  const parts = tx.select({
    id: part.id, unit: part.unit, trackingMode: part.trackingMode, archivedAtMs: part.archivedAtMs,
  }).from(part).where(inArray(part.id, ids)).all();
  const choices = new Map(parts.map(item => [item.id, item]));
  for (const [key, line] of lines) {
    const item = choices.get(line.partId);
    if (item && line.expectedUnit !== undefined && item.unit !== line.expectedUnit) {
      throw new ConflictError("consumable_unit_changed", "Check the amount in the supply’s new unit.", {
        partId: item.id, unit: item.unit,
      });
    }
    // Keep an untouched archived link or historical fraction when editing another supply.
    if (sameLine(saved?.get(key), line)) continue;
    if (!item || item.archivedAtMs !== null) {
      throw new ConflictError("consumable_unavailable", "Choose an available supply or remove this line.", {
        partId: line.partId,
      });
    }
    if (item.trackingMode === "discrete" && !isWholeUnit(line.qtyMilli)) {
      throw new ValidationError("qty_not_whole_unit", "Enter a whole number for this supply.", { partId: item.id });
    }
  }
}

function insertEquipment(tx: Db, session: OperationActor, input: CreateAssetInput): string {
  const ctx = userContext(session, tx);
  const at = nowMs();
  const id = newId();

  checkEquipmentLocation(tx, input);
  assertCreatableStatus(input.status);
  checkConsumables(tx, byItemAndRole(input.consumables));

  tx.insert(asset)
    .values({
      id,
      name: input.name,
      category: input.category,
      manufacturer: input.manufacturer ?? null,
      modelName: input.modelName ?? null,
      serialNumber: input.serialNumber ?? null,
      productCode: input.productCode ?? null,
      locationId: input.locationId ?? null,
      parentAssetId: input.parentAssetId ?? null,
      isVirtual: input.isVirtual,
      status: input.status,
      installedOn: input.installedOn ?? null,
      installedOnPrecision: input.installedOnPrecision ?? null,
      purchasePriceCents: input.purchasePriceCents ?? null,
      currency: input.currency ?? "EUR",
      warrantyUntil: input.warrantyUntil ?? null,
      expectedLifeYears: input.expectedLifeYears ?? null,
      notes: input.notes ?? null,
      createdAtMs: at,
      createdBy: ctx.actorUserId,
      updatedAtMs: at,
      updatedBy: ctx.actorUserId,
    })
    .run();

  for (const line of input.consumables) {
    tx.insert(assetConsumable)
      .values({
        id: newId(),
        assetId: id,
        partId: line.partId,
        role: line.role,
        qtyMilli: line.qtyMilli,
        notes: line.notes ?? null,
      })
      .run();
  }

  const systemIds = [...new Set(input.systemIds)];
  if (systemIds.length) {
    const choices = tx.select({ id: system.id, members: count(systemAsset.assetId) })
      .from(system).leftJoin(systemAsset, eq(systemAsset.systemId, system.id))
      .where(and(inArray(system.id, systemIds), eq(system.status, "active")))
      .groupBy(system.id).all();
    if (choices.length !== systemIds.length || choices.some((choice) => choice.members >= SYSTEM_MEMBER_LIMIT)) {
      throw new ConflictError("equipment_details_unavailable", "A selected system is full or no longer active.");
    }
    tx.insert(systemAsset).values(systemIds.map((systemId) => ({ systemId, assetId: id }))).run();
  }

  if (input.haDeviceId != null) {
    insertDeviceLink(tx, ctx, {
      assetId: id,
      deviceId: input.haDeviceId,
      role: "primary",
      atMs: at,
    });
  }
  for (const link of input.haEntityLinks) {
    insertEntityLink(tx, ctx, {
      assetId: id,
      registryId: link.registryId,
      role: link.role,
      atMs: at,
    });
  }

  writeAudit(tx, ctx, {
    entityTable: "asset",
    entityId: id,
    action: "created",
    summary: `equipment ${input.name} created`,
  });
  return id;
}

export const createEquipment = action(createAssetInput, (input, session) => {
  const { db } = getDb();
  const assetId = mapDomainErrors(() => writeTx(db, tx => insertEquipment(tx, session, input)));
  revalidateEquipment(assetId);
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return { assetId };
});

/** The upload route calls this inside attachment registration. No file or equipment is published if validation fails. */
export function saveEquipmentDraft(tx: Db, session: OperationActor, draft: EquipmentDraft, file?: {
  id: string; mime: string; role: "manual" | "nameplate"; filename: string;
}) {
  const { expectedAccountId, requestId, ...equipment } = draft;
  const userId = session.user.id;
  if (expectedAccountId !== userId) throw new HttpError(403, "equipment_account_changed");
  // File processing can outlast the membership check at the start of the HTTP request.
  if (!isActiveMember(tx, userId)) throw new HttpError(401, "unauthorized");
  if (file && !file.mime.startsWith("image/") && !(file.role === "manual" && file.mime === "application/pdf")) {
    throw new HttpError(415, "equipment_file_type_invalid");
  }
  const key = EQUIPMENT_CREATE_RECEIPT_PREFIX + createHash("sha256").update(JSON.stringify([userId, requestId])).digest("hex");
  // The attachment ID already identifies the normalized bytes by content hash, including in an upload race.
  const payloadHash = createHash("sha256").update(JSON.stringify([equipment, file ?? null])).digest("hex");
  const receipt = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
    .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
  if (receipt) {
    const saved = JSON.parse(receipt.response) as { payloadHash: string; assetId: string; linkId: string | null };
    if (saved.payloadHash !== payloadHash) throw new HttpError(409, "equipment_draft_changed", undefined, { assetId: saved.assetId });
    return { assetId: saved.assetId, linkId: saved.linkId };
  }
  let assetId: string;
  try {
    assetId = mapDomainErrors(() => insertEquipment(tx, session, equipment));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
      throw new HttpError(409, "equipment_details_unavailable", undefined, { fieldErrors: { parentAssetId: ["Review linked equipment, supplies and systems."] } });
    }
    throw error;
  }
  const linkId = file ? linkEquipmentAttachment(tx, session, { assetId, attachmentId: file.id, role: file.role }) : null;
  tx.insert(idempotencyKey).values({ key, userId, createdAtMs: nowMs(), responseJson: JSON.stringify({ payloadHash, assetId, linkId }) }).run();
  return { assetId, linkId };
}

export const createEquipmentDraft = action(equipmentDraftInput, (input, session) => {
  const result = writeTx(getDb().db, tx => saveEquipmentDraft(tx, session, input));
  revalidateEquipment(result.assetId);
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return result;
});

export const createEquipmentFromFile = action(createEquipmentFromFileInput, (input, session) => {
  const userId = session.user.id;
  if (input.expectedAccountId !== userId) throw new HttpError(403, "filing_account_changed");
  const key = EQUIPMENT_FROM_FILE_RECEIPT_PREFIX + createHash("sha256")
    .update(JSON.stringify([userId, input.requestId])).digest("hex");
  const payloadHash = createHash("sha256")
    .update(JSON.stringify([input.fileId, input.name, input.status, input.role])).digest("hex");

  const result = mapDomainErrors(() => writeTx(getDb().db, tx => {
    const receipt = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
      .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (receipt) {
      const saved = JSON.parse(receipt.response) as { payloadHash: string; assetId: string; linkId: string };
      if (saved.payloadHash !== payloadHash) throw new ConflictError("equipment_from_file_request_conflict", "This request was already saved with different details.");
      return { assetId: saved.assetId, linkId: saved.linkId };
    }

    const file = tx.select({ mime: attachment.mime }).from(attachment).where(eq(attachment.id, input.fileId)).get();
    if (!file) throw new HttpError(404, "document_not_found");
    if (file.mime !== "application/pdf" && !file.mime.startsWith("image/")) throw new HttpError(400, "unsupported_equipment_file");
    const assetId = insertEquipment(tx, session, createAssetInput.parse({
      name: input.name, category: "appliance", status: input.status,
    }));
    const linkId = linkEquipmentAttachment(tx, session, { assetId, attachmentId: input.fileId, role: input.role });
    tx.insert(idempotencyKey).values({
      key, userId, responseJson: JSON.stringify({ payloadHash, assetId, linkId }), createdAtMs: nowMs(),
    }).run();
    return { assetId, linkId };
  }));
  revalidateEquipment(result.assetId);
  revalidatePath("/documents");
  revalidatePath(`/documents/${input.fileId}`);
  return result;
});

type EquipmentIdentifiers = Pick<typeof asset.$inferSelect, "modelName" | "serialNumber"> & { manufacturer?: string | null };

/** An untouched field follows the unit. An edited field may replace only the value the member reviewed. */
function reviewedIdentifiers(current: EquipmentIdentifiers, edits: Partial<EquipmentIdentifiers>, expected: EquipmentIdentifiers) {
  for (const field of ["manufacturer", "modelName", "serialNumber"] as const) {
    if (field === "manufacturer" && expected.manufacturer === undefined) continue;
    // Older imports may store an unfilled identifier as an empty string.
    const savedValue = current[field] || null;
    if (edits[field] !== undefined && savedValue !== (expected[field] || null) && savedValue !== edits[field]) {
      throw new ConflictError("equipment_identifiers_changed", "Review the identifiers currently on the equipment.", {
        modelName: current.modelName, serialNumber: current.serialNumber,
        ...(expected.manufacturer !== undefined ? { manufacturer: current.manufacturer ?? null } : {}),
      });
    }
  }
  return {
    modelName: edits.modelName === undefined ? current.modelName : edits.modelName,
    serialNumber: edits.serialNumber === undefined ? current.serialNumber : edits.serialNumber,
  };
}

export const saveNameplateIdentifiers = action(saveNameplateIdentifiersInput, (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  const result = mapDomainErrors(() => writeTx(getDb().db, tx => {
    const source = readNameplateUnit(tx, input);
    if (!source) throw new HttpError(409, "nameplate_link_changed");
    const identifiers = reviewedIdentifiers(source, input, input.expectedIdentifiers);
    const changes: Record<string, [string | null, string | null]> = {};
    for (const field of ["modelName", "serialNumber"] as const) {
      if (identifiers[field] !== source[field]) changes[field] = [source[field], identifiers[field]];
    }
    if (Object.keys(changes).length) {
      const ctx = userContext(session, tx);
      tx.update(asset).set({ ...identifiers, updatedAtMs: Math.max(nowMs(), source.updatedAtMs + 1), updatedBy: ctx.actorUserId })
        .where(eq(asset.id, source.id)).run();
      writeAudit(tx, ctx, { entityTable: "asset", entityId: source.id, action: "updated",
        summary: "Equipment identifiers updated from nameplate", changes });
    }
    return { assetId: source.id, ...identifiers };
  }));
  revalidateEquipment(result.assetId);
  revalidatePath(`/documents/${input.fileId}`);
  return result;
});

type EquipmentLocation = { locationId: string | null; isVirtual: boolean };

function sameLocation(a: EquipmentLocation, b: EquipmentLocation) {
  return a.locationId === b.locationId && a.isVirtual === b.isVirtual;
}

/** A parked edit only owns the fields it sends. Money is one value, even across a currency change. */
function reviewedDetails(before: typeof asset.$inferSelect, input: UpdateAssetInput) {
  const expected = input.expectedDetails;
  const details = {
    productCode: input.productCode ?? null,
    parentAssetId: input.parentAssetId ?? null,
    purchasePriceCents: input.purchasePriceCents ?? null,
    currency: input.currency ?? "EUR",
    warrantyUntil: input.warrantyUntil ?? null,
    expectedLifeYears: input.expectedLifeYears ?? null,
  };
  // Original full-record edits (including the MCP patch adapter) retain their defaults.
  if (!expected) return details;
  const current = {
    productCode: before.productCode || null,
    parentAssetId: before.parentAssetId,
    purchasePriceCents: before.purchasePriceCents,
    currency: before.currency ?? "EUR",
    warrantyUntil: before.warrantyUntil,
    expectedLifeYears: before.expectedLifeYears,
  };
  const conflict = (["productCode", "parentAssetId", "warrantyUntil", "expectedLifeYears"] as const)
    .some(field => input[field] !== undefined && expected[field] !== current[field] && details[field] !== current[field]);
  const samePrice = (value: typeof current) =>
    value.purchasePriceCents === current.purchasePriceCents && value.currency === current.currency;
  if (conflict || (input.purchasePriceCents !== undefined && !samePrice(expected) && !samePrice(details))) {
    throw new ConflictError("equipment_details_changed", "Review the current equipment details.", current);
  }
  return {
    productCode: input.productCode === undefined ? before.productCode : details.productCode,
    parentAssetId: input.parentAssetId === undefined ? before.parentAssetId : details.parentAssetId,
    purchasePriceCents: input.purchasePriceCents === undefined ? before.purchasePriceCents : details.purchasePriceCents,
    currency: input.currency === undefined ? before.currency : details.currency,
    warrantyUntil: input.warrantyUntil === undefined ? before.warrantyUntil : details.warrantyUntil,
    expectedLifeYears: input.expectedLifeYears === undefined ? before.expectedLifeYears : details.expectedLifeYears,
  };
}

export const updateEquipment = action(updateAssetInput, (input, session) => {
  if (input.expectedAccountId !== undefined && input.expectedAccountId !== session.user.id) {
    throw new HttpError(403, "equipment_account_changed");
  }
  const { db } = getDb();
  const saved = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const before = tx.select().from(asset).where(eq(asset.id, input.assetId)).get();
      if (!before) throw new NotFoundError("asset", input.assetId);
      // Editing details may put a planned unit into service. Removal and replacement each
      // have their own transaction for the date, maintenance plans, and equipment links.
      const status = input.status ?? before.status;
      if (status !== before.status &&
        !(before.status === "planned" && status === "installed" && input.expectedStatus === "planned")) {
        throw new ConflictError("equipment_status_changed", "Review the equipment’s current status.", { status: before.status });
      }
      // An untouched title in a parked form must not undo a background device rename.
      const name = input.name === input.expectedName ? before.name : input.name;
      if (input.expectedName !== undefined && before.name !== input.expectedName && name !== before.name) {
        throw new ConflictError("equipment_name_changed", "The equipment name changed.", { name: before.name });
      }
      // Saving an unrelated field in a parked form must preserve a directory correction.
      const category = input.category === input.expectedCategory ? before.category : input.category;
      if (input.expectedCategory !== undefined && before.category !== input.expectedCategory && category !== before.category) {
        throw new ConflictError("equipment_category_changed", "The equipment category changed.", { category: before.category });
      }
      const guardedNotes = input.expectedNotes !== undefined;
      const notes = guardedNotes && input.notes === undefined ? before.notes : input.notes ?? null;
      if (guardedNotes && (before.notes || null) !== input.expectedNotes && notes !== before.notes) {
        throw new ConflictError("equipment_notes_changed", "The equipment notes changed while this form was open.", { notes: before.notes });
      }
      // Selecting software also clears its room. Merge the two fields together so a
      // parked edit cannot undo a move or combine a newer room with a software unit.
      const current = { locationId: before.locationId, isVirtual: before.isVirtual };
      const requested = { locationId: input.locationId ?? null, isVirtual: input.isVirtual };
      const original = input.expectedLocation;
      const place = original && sameLocation(original, requested) ? current : requested;
      if (original && !sameLocation(original, current) && !sameLocation(place, current)) {
        throw new ConflictError("equipment_location_changed", "The location or equipment type changed.", current);
      }
      checkEquipmentLocation(tx, place);
      if (input.parentAssetId === input.assetId) {
        throw new ValidationError("self_parent", "a unit cannot be its own parent");
      }
      const expected = input.expectedInstallationDate;
      // Guarded edits send only a changed date pair. Explicit null still clears a field.
      const requestedDate = expected && input.installedOn === undefined ? before.installedOn : input.installedOn ?? null;
      const requestedPrecision = expected && input.installedOnPrecision === undefined
        ? before.installedOnPrecision
        : input.installedOnPrecision ?? null;
      const changedSinceOpening = expected !== undefined &&
        (before.installedOn !== expected.installedOn || before.installedOnPrecision !== expected.installedOnPrecision);
      if (changedSinceOpening &&
          (before.installedOn !== requestedDate || before.installedOnPrecision !== requestedPrecision)) {
        throw new ConflictError("installation_date_changed", "The installation date changed while this form was open.", {
          installedOn: before.installedOn,
          installedOnPrecision: before.installedOnPrecision,
        });
      }
      const next = {
        name,
        category,
        manufacturer: input.expectedIdentifiers?.manufacturer !== undefined && input.manufacturer === undefined
          ? before.manufacturer : input.manufacturer ?? null,
        ...(input.expectedIdentifiers
          ? reviewedIdentifiers(before, input, input.expectedIdentifiers)
          : { modelName: input.modelName ?? null, serialNumber: input.serialNumber ?? null }),
        ...reviewedDetails(before, input),
        locationId: place.locationId,
        isVirtual: place.isVirtual,
        status,
        installedOn: requestedDate,
        installedOnPrecision: requestedPrecision,
        notes,
        updatedAtMs: Math.max(nowMs(), before.updatedAtMs + 1),
        updatedBy: ctx.actorUserId,
      };
      tx.update(asset).set(next).where(eq(asset.id, input.assetId)).run();
      if (name !== before.name) {
        tx.update(assetHaLink).set({ importedDeviceName: null, updatedAtMs: next.updatedAtMs, updatedBy: ctx.actorUserId })
          .where(and(eq(assetHaLink.assetId, input.assetId), isNotNull(assetHaLink.importedDeviceName))).run();
      }

      const changes: Record<string, [unknown, unknown]> = {};
      for (const [key, value] of Object.entries(next)) {
        if (key === "updatedAtMs" || key === "updatedBy") continue;
        const previous = (before as unknown as Record<string, unknown>)[key];
        if (previous !== value) changes[key] = [previous, value];
      }
      if (Object.keys(changes).length > 0) {
        writeAudit(tx, ctx, {
          entityTable: "asset",
          entityId: input.assetId,
          action: "updated",
          summary: `equipment ${name} updated`,
          changes,
        });
      }
      return {
        statusChanged: status !== before.status, categoryChanged: category !== before.category,
        locationChanged: !sameLocation(place, current), updatedAtMs: next.updatedAtMs,
      };
    }),
  );
  revalidateEquipment(input.assetId);
  if (saved.categoryChanged || saved.locationChanged) revalidatePath("/house");
  if (saved.statusChanged) {
    revalidatePath("/today");
    revalidatePath("/tasks/new");
    revalidatePath("/plans/new");
  }
  return { assetId: input.assetId, updatedAtMs: saved.updatedAtMs };
});

export const setConsumables = action(setConsumablesInput, (input, session) => {
  if (input.accountId !== undefined && input.accountId !== session.user.id) {
    throw new HttpError(403, "equipment_account_changed");
  }
  const { db } = getDb();
  const updatedAtMs = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const unit = tx.select({ updatedAtMs: asset.updatedAtMs }).from(asset).where(eq(asset.id, input.assetId)).get();
      if (!unit) throw new NotFoundError("asset", input.assetId);
      const current = tx.select().from(assetConsumable).where(eq(assetConsumable.assetId, input.assetId)).all();
      const saved = byItemAndRole(current);
      const requested = byItemAndRole(input.consumables);
      // A retry after a lost response can already be fully applied. Neither reorder the
      // lines nor write a second audit entry. Other edits to the equipment are independent.
      const unchanged = sameSet(saved, requested);
      if (!unchanged && input.fromFit) {
        const fit = input.fromFit;
        const currentFit = tx.select({ replaced: asset.replacedByAssetId, archived: part.archivedAtMs })
          .from(partCompatibility)
          .innerJoin(asset, eq(asset.id, partCompatibility.assetId))
          .innerJoin(part, eq(part.id, partCompatibility.partId))
          .where(and(eq(partCompatibility.id, fit.fitId), eq(asset.id, input.assetId),
            eq(asset.name, fit.unitName), inArray(asset.status, ["installed", "planned"]),
            eq(part.id, fit.partId), eq(part.name, fit.partName))).get();
        if (!currentFit || currentFit.replaced !== null || currentFit.archived !== null) {
          throw new ConflictError("equipment_fit_changed", "Check the latest equipment and supply before editing.");
        }
      }
      if (!unchanged && input.expectedConsumables && !sameSet(saved, byItemAndRole(input.expectedConsumables))) {
        throw new ConflictError("equipment_consumables_changed", "Review the latest supplies before saving.", {
          current: current.map(({ partId, role, qtyMilli, notes }) => ({ partId, role, qtyMilli, notes })),
        });
      }
      checkConsumables(tx, requested, saved);
      if (unchanged) return unit.updatedAtMs;

      for (const [key, row] of saved) {
        if (!requested.has(key)) tx.delete(assetConsumable).where(eq(assetConsumable.id, row.id)).run();
      }
      for (const [key, line] of requested) {
        const row = saved.get(key);
        if (sameLine(row, line)) continue;
        const notes = line.notes === undefined ? row?.notes ?? null : line.notes;
        if (row) {
          tx.update(assetConsumable).set({ qtyMilli: line.qtyMilli, notes }).where(eq(assetConsumable.id, row.id)).run();
        } else {
          tx.insert(assetConsumable).values({
            id: newId(), assetId: input.assetId, partId: line.partId, role: line.role, qtyMilli: line.qtyMilli, notes,
          }).run();
        }
      }
      // MCP checks the equipment revision before replacing the list, including after a browser edit.
      const stamp = Math.max(nowMs(), unit.updatedAtMs + 1);
      tx.update(asset).set({ updatedAtMs: stamp, updatedBy: ctx.actorUserId }).where(eq(asset.id, input.assetId)).run();
      writeAudit(tx, ctx, {
        entityTable: "asset",
        entityId: input.assetId,
        action: "updated",
        summary: `consumables set to ${input.consumables.length} line(s)`,
      });
      return stamp;
    }),
  );
  revalidateEquipment(input.assetId);
  revalidatePath("/supplies");
  revalidatePath("/supplies/shopping");
  revalidatePath("/today");
  for (const task of db.select({ id: maintenanceOccurrence.id }).from(maintenanceOccurrence)
    .where(and(eq(maintenanceOccurrence.assetId, input.assetId), eq(maintenanceOccurrence.source, "condition"),
      inArray(maintenanceOccurrence.status, ["pending", "due"]))).all()) {
    revalidatePath(`/tasks/${task.id}`);
  }
  if (input.fromFit) revalidatePath(`/supplies/${input.fromFit.partId}`);
  return { assetId: input.assetId, updatedAtMs };
});

/**
 * Take a unit out of service **without** claiming a replacement.
 *
 * Deliberately separate from `replaceEquipment`: retiring is not a swap, and pretending it is
 * would put a `replaced_by` pointer on a row where nothing replaced anything.
 */
export const retireEquipment = action(retireAssetInput, (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const row = tx.select().from(asset).where(eq(asset.id, input.assetId)).get();
      if (!row) throw new NotFoundError("asset", input.assetId);
      if (row.replacedByAssetId !== null) {
        throw new ValidationError(
          "already_replaced",
          "this unit was replaced; its successor carries the service record now",
        );
      }
      tx.update(asset)
        .set({
          status: input.status,
          removedOn: input.removedOn,
          notes:
            input.notes == null
              ? row.notes
              : [row.notes, input.notes].filter(Boolean).join("\n\n"),
          updatedAtMs: nowMs(),
          updatedBy: ctx.actorUserId,
        })
        .where(eq(asset.id, input.assetId))
        .run();

      // Links to a unit that is gone are retired, not deleted: the history of what was linked is
      // part of the record, and a deleted link cannot be explained later.
      retireEquipmentLinks(tx, ctx, [input.assetId], ctx.clock.now());

      writeAudit(tx, ctx, {
        entityTable: "asset",
        entityId: input.assetId,
        action: "updated",
        summary: `${row.name} marked ${input.status} on ${input.removedOn}`,
        changes: { status: [row.status, input.status] },
      });
    }),
  );
  revalidateEquipment(input.assetId);
  return { assetId: input.assetId };
});

/** Swap the reviewed links in place, even in a full system. Membership edits can happen
 * independently of either equipment revision. Declared rooms and prior work stay untouched. */
function moveReplacementSystems(tx: Db, ctx: DomainContext, input: ReplaceAssetFormInput, newAssetId: string): void {
  const reviewed = input.review?.moveSystems;
  if (!reviewed) return;
  const spare = alias(systemAsset, "spare");
  const rows = tx.select({
    id: system.id, name: system.name, kind: system.kind, updatedAtMs: system.updatedAtMs,
    role: systemAsset.role, spareId: spare.assetId, spareRole: spare.role,
  }).from(systemAsset)
    .innerJoin(system, eq(system.id, systemAsset.systemId))
    .leftJoin(spare, and(eq(spare.systemId, system.id), eq(spare.assetId, newAssetId)))
    .where(and(eq(systemAsset.assetId, input.oldAssetId), eq(system.status, "active"))).all();
  const expected = new Map(reviewed.map(row => [row.id, row]));
  if (rows.length !== expected.size || rows.some(row => {
    const saved = expected.get(row.id);
    return !saved || saved.name !== row.name || saved.kind !== row.kind ||
      saved.updatedAtMs !== row.updatedAtMs || saved.role !== row.role;
  })) throw new ConflictError("replacement_systems_changed");
  if (rows.some(row => row.role !== null && row.spareRole !== null && row.spareRole !== row.role)) {
    throw new ConflictError("replacement_system_role_conflict");
  }

  for (const row of rows) {
    const oldLink = and(eq(systemAsset.systemId, row.id), eq(systemAsset.assetId, input.oldAssetId));
    const role = row.spareRole ?? row.role;
    if (row.spareId === null) {
      tx.update(systemAsset).set({ assetId: newAssetId }).where(oldLink).run();
    } else {
      tx.delete(systemAsset).where(oldLink).run();
      if (role !== row.spareRole) tx.update(systemAsset).set({ role })
        .where(and(eq(systemAsset.systemId, row.id), eq(systemAsset.assetId, newAssetId))).run();
    }
    tx.update(system).set({
      updatedBy: ctx.actorUserId, updatedAtMs: Math.max(ctx.clock.now(), row.updatedAtMs + 1),
    }).where(eq(system.id, row.id)).run();
    writeAudit(tx, ctx, {
      entityTable: "system", entityId: row.id, action: "updated", requestId: input.idempotencyKey,
      summary: `Moved equipment membership in ${row.name} to the replacement unit`,
      changes: {
        oldMember: [{ assetId: input.oldAssetId, role: row.role }, null],
        newMember: [row.spareId === null ? null : { assetId: row.spareId, role: row.spareRole }, { assetId: newAssetId, role }],
      },
    });
  }
}

export const replaceEquipment = action(replaceAssetInput, (input, session) => {
  if (input.review && input.review.accountId !== session.user.id) throw new HttpError(403, "account_changed");
  const { db } = getDb();
  const result = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      if (input.review) {
        const ids = input.existingAssetId ? [input.oldAssetId, input.existingAssetId] : [input.oldAssetId];
        const versions = new Map(tx.select({ id: asset.id, at: asset.updatedAtMs, status: asset.status }).from(asset)
          .where(inArray(asset.id, ids)).all().map(row => [row.id, row]));
        const source = versions.get(input.oldAssetId);
        if (!source || source.at !== input.review.oldUpdatedAtMs ||
            (input.review.moveSystems && source.status !== "installed" && source.status !== "planned") ||
            (input.existingAssetId && versions.get(input.existingAssetId)?.at !== input.review.spare?.updatedAtMs)) {
          throw new ConflictError("replacement_changed");
        }
      }
      const ctx = userContext(session, tx);
      const swap = replaceAssetDomain(tx, ctx, {
        oldAssetId: input.oldAssetId,
        replacedOn: input.replacedOn,
        reason: input.reason,
        cloneConsumables: input.cloneConsumables,
        cloneHaLinks: input.cloneHaLinks,
        notes: input.notes ?? null,
        newAsset:
          input.existingAssetId != null
            ? { existingAssetId: input.existingAssetId }
            : {
                name: input.newAsset?.name,
                category: input.newAsset?.category,
                productDetails: input.newAsset?.productDetails,
                manufacturer: input.newAsset?.manufacturer,
                modelName: input.newAsset?.modelName,
                serialNumber: input.newAsset?.serialNumber,
                productCode: input.newAsset?.productCode,
                locationId: input.newAsset?.locationId,
                parentAssetId: input.newAsset?.parentAssetId,
                isVirtual: input.newAsset?.isVirtual,
                installedOnPrecision: input.newAsset?.installedOnPrecision ?? undefined,
                purchasePriceCents: input.newAsset?.purchasePriceCents,
                currency: input.newAsset?.currency,
                warrantyUntil: input.newAsset?.warrantyUntil,
                expectedLifeYears: input.newAsset?.expectedLifeYears,
                notes: input.newAsset?.notes,
              },
      });
      moveReplacementSystems(tx, ctx, input, swap.newAsset.id);
      return swap;
    }),
  );
  revalidateEquipment(input.oldAssetId);
  revalidateEquipment(result.newAsset.id);
  if (result.repointedPlanIds.length) {
    const sources = db.selectDistinct({ procedureId: maintenancePlan.procedureId }).from(maintenancePlan)
      .where(inArray(maintenancePlan.id, result.repointedPlanIds)).all();
    for (const { procedureId } of sources) if (procedureId) revalidatePath(`/procedures/${procedureId}`);
  }
  revalidatePath("/settings/system");
  return {
    newAssetId: result.newAsset.id,
    newAssetName: result.newAsset.name,
    repointedPlanIds: result.repointedPlanIds,
    retiredLinkIds: result.retiredLinkIds,
    clonedLinkIds: result.clonedLinkIds,
    consumableIds: result.consumableIds,
  };
});
