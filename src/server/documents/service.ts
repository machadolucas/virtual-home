import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { Db } from "@/db/client";
import { attachment, attachmentLink, asset, location, project, projectLink, serviceBooking, serviceDocument, serviceProvider, completion, maintenanceOccurrence, SERVICE_DOCUMENT_KINDS } from "@/db/schema";
import { ASSET_DOCUMENT_ROLES, ASSET_STATUS_LABEL } from "@/features/assets/labels";
import { equipmentDirectoryLocationId } from "@/server/queries/equipmentHouse";
import { equipmentModels, type EquipmentModel } from "@/server/queries/assets/haProduct";
import { HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";
import { newId } from "@/db/ids";
import { assertPhotoCanDetach } from "@/server/operations/maintenance/taskPhotos";
import { HttpError } from "@/server/api/handler";
import { publish, EVENT_TOPICS } from "@/server/events/outbox";
import { formatDate, formatInstant } from "@/features/maintenance/dueDate";
import { recordedOutcome, recordedWhen } from "@/features/maintenance/recordedWork";
import { loadHousehold } from "@/domain/occurrence";
import { auditLog } from "@/db/schema/household";
const id = z.string().min(1).max(200);
const nullableText = z.string().trim().max(10000).nullable().optional();
export const documentMetadataInput = z.strictObject({
  id, expectedUpdatedAtMs: z.number().int(),
  expectedMetadata: z.strictObject({ caption: z.string().nullable(), originalFilename: z.string() }).optional(),
  caption: z.string().trim().max(500).nullable().optional(), originalFilename: z.string().trim().min(1).max(240).optional(),
});
export const documentLinkInput = z.strictObject({ attachmentId: id, entityKind: z.enum(["asset", "project"]), entityId: id, role: z.string().trim().min(1).max(40).default("document") });
export const equipmentFileTypeInput = z.strictObject({
  linkId: id, attachmentId: id, equipmentId: id,
  expectedRole: z.enum(ASSET_DOCUMENT_ROLES).nullable(),
  role: z.enum(ASSET_DOCUMENT_ROLES),
  idempotencyKey: z.string().min(8).max(200).optional(),
});
export type EquipmentFileTypeChange = z.infer<typeof equipmentFileTypeInput>;
const expectedVisit = z.strictObject({
  type: z.enum(["booking", "completion"]), id, updatedAtMs: z.number().int(),
  assetId: id.nullable(), providerId: id.nullable(), occurrenceId: id,
});
const pickedVisit = expectedVisit.extend({ occurrenceId: id.nullable() });
type PickedVisit = z.infer<typeof pickedVisit>;
export const serviceSelection = z.strictObject({
  fileEquipmentId: id.optional(), booking: pickedVisit.optional(), completion: pickedVisit.optional(),
});
export type ServiceVisit = { type: "booking" | "completion"; id: string };
export const serviceDocumentInput = z.strictObject({ expectedVisit: expectedVisit.optional(), id: id.optional(), expectedUpdatedAtMs: z.number().int().optional(), kind: z.enum(SERVICE_DOCUMENT_KINDS), attachmentId: id.nullable(), providerId: id.nullable(), assetId: id.nullable(), bookingId: id.nullable(), completionId: id.nullable(), documentNo: nullableText, notes: nullableText, issuedOn: z.iso.date().nullable().optional(), validUntil: z.iso.date().nullable().optional(), amountCents: z.number().int().min(0).nullable().optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional() }).refine(v => v.assetId || v.bookingId || v.completionId, "Choose equipment, a booking or a completion for this service document.");
export function auditDocument(db: Db, userId: string, table: string, entityId: string, action: string) {
  publish(db, [{topic:EVENT_TOPICS.documentChanged,entityKey:entityId,payload:{id:entityId,table,action}}]);
  db.insert(auditLog).values({ id: newId(), atMs: Date.now(), actorKind: "user", actorUserId: userId, entityTable: table, entityId, action, summary: `${action} document` }).run();
}
export function updateDocumentMetadata(db: Db, userId: string, raw: z.input<typeof documentMetadataInput>) {
  const input = documentMetadataInput.parse(raw);
  const row = db.select().from(attachment).where(eq(attachment.id, input.id)).get();
  if (!row) throw new HttpError(404, "document_not_found");
  if (input.expectedMetadata) {
    const expected = input.expectedMetadata;
    const fields = (["caption", "originalFilename"] as const).filter(key => input[key] !== undefined && input[key] !== row[key]);
    const conflicts = fields.filter(key => row[key] !== expected[key]);
    if (conflicts.length) throw new HttpError(409, "document_metadata_changed", "Review the changed file details.", {
      conflicts, current: { caption: row.caption, originalFilename: row.originalFilename },
    });
    if (!fields.length) return { id: row.id, updatedAtMs: row.updatedAtMs };
  } else if (row.updatedAtMs !== input.expectedUpdatedAtMs) {
    throw new HttpError(409, "document_changed", "This document changed. Refresh before saving.");
  }
  const documentId = input.id;
  const patch = { ...(input.caption !== undefined ? {caption:input.caption} : {}), ...(input.originalFilename !== undefined ? {originalFilename:input.originalFilename} : {}) };
  const updatedAtMs = Math.max(Date.now(), row.updatedAtMs + 1);
  db.update(attachment).set({ ...patch, updatedAtMs, updatedBy: userId }).where(eq(attachment.id, documentId)).run();
  auditDocument(db, userId, "attachment", documentId, "updated");
  return { id: documentId, updatedAtMs };
}
/** An explicit Manuals upload may reuse bytes already filed in the library. Keep its original metadata and links. */
export function markDocumentManual(db: Db, userId: string, fileId: string) {
  const row = db.select().from(attachment).where(eq(attachment.id, fileId)).get();
  if (!row) throw new HttpError(404, "document_not_found");
  if (row.kind === "manual") return row;
  const manual = db.update(attachment)
    .set({ kind: "manual", updatedAtMs: Math.max(Date.now(), row.updatedAtMs + 1), updatedBy: userId })
    .where(eq(attachment.id, fileId)).returning().get();
  auditDocument(db, userId, "attachment", fileId, "updated");
  return manual;
}

export const houseFilingInput = z.strictObject({
  id, expectedType: z.enum(HOUSE_DOCUMENT_TYPES).nullable(), type: z.enum(HOUSE_DOCUMENT_TYPES).nullable(),
});

export function changeHouseFiling(db: Db, userId: string, input: z.infer<typeof houseFilingInput>) {
  const file = db.select().from(attachment).where(eq(attachment.id, input.id)).get();
  if (!file) throw new HttpError(404, "document_not_found");
  if (file.houseDocumentType === input.type) return file;
  if (file.houseDocumentType !== input.expectedType) throw new HttpError(409, "house_filing_changed", "The filing changed.", { type: file.houseDocumentType, updatedAtMs: file.updatedAtMs });
  const updated = db.update(attachment).set({
    houseDocumentType: input.type, updatedBy: userId, updatedAtMs: Math.max(Date.now(), file.updatedAtMs + 1),
  }).where(eq(attachment.id, file.id)).returning().get();
  auditDocument(db, userId, "attachment", file.id, "updated");
  return updated;
}

/** Apply the upload destination only to an unfiled copy. Explicit reader edits own later changes. */
export function fileHouseUpload(db: Db, userId: string, id: string, type: HouseDocumentType = "general") {
  const file = db.select().from(attachment).where(eq(attachment.id, id)).get();
  if (!file) throw new HttpError(404, "document_not_found");
  return file.houseDocumentType !== null ? file : changeHouseFiling(db, userId, { id, expectedType: null, type });
}
export function linkDocument(db: Db, userId: string, raw: z.input<typeof documentLinkInput>) {
  const input = documentLinkInput.parse(raw);
  if (!db.select({ id: attachment.id }).from(attachment).where(eq(attachment.id, input.attachmentId)).get()) throw new HttpError(404, "document_not_found");
  const target = input.entityKind === "asset" ? db.select({ id: asset.id }).from(asset).where(eq(asset.id, input.entityId)).get() : db.select({ id: project.id }).from(project).where(eq(project.id, input.entityId)).get();
  if (!target) throw new HttpError(404, "target_not_found");
  const old = db.select().from(attachmentLink).where(and(eq(attachmentLink.attachmentId, input.attachmentId), eq(attachmentLink.entityKind, input.entityKind), eq(attachmentLink.entityId, input.entityId), eq(attachmentLink.role, input.role))).get();
  if (old) return { id: old.id };
  const linkId = newId(); db.insert(attachmentLink).values({ id: linkId, ...input }).run(); auditDocument(db, userId, "attachment_link", linkId, "created"); return { id: linkId };
}
/** Caller holds writeTx. Refiling only changes the selected association with this equipment. */
export function changeEquipmentFileType(db: Db, userId: string, raw: z.input<typeof equipmentFileTypeInput>) {
  const input = equipmentFileTypeInput.parse(raw);
  const scope = and(eq(attachmentLink.attachmentId, input.attachmentId),
    eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.entityId, input.equipmentId));
  const source = db.select().from(attachmentLink).where(and(scope, eq(attachmentLink.id, input.linkId))).get();
  const destination = db.select().from(attachmentLink).where(and(scope, eq(attachmentLink.role, input.role))).get();
  if (!source) {
    // A previous submission can already have merged the source into the surviving link.
    if (destination) return { id: destination.id };
    throw new HttpError(404, "document_link_not_found");
  }
  if (source.role === input.role) return { id: source.id };
  if (source.role !== input.expectedRole) throw new HttpError(409, "equipment_file_type_changed");
  if (destination) {
    db.delete(attachmentLink).where(eq(attachmentLink.id, source.id)).run();
    auditDocument(db, userId, "attachment_link", source.id, "merged");
    return { id: destination.id };
  }
  db.update(attachmentLink).set({ role: input.role }).where(eq(attachmentLink.id, source.id)).run();
  auditDocument(db, userId, "attachment_link", source.id, "updated");
  return { id: source.id };
}
/** Only suggest an unambiguous original. An older filing on a replaced unit counts
 * as another unit too, since an invoice can apply to the previous equipment. */
export function fileEquipmentHints(db: Db, fileIds: string[]) {
  const hints = new Map<string, string>();
  if (!fileIds.length) return hints;
  const rows = db.selectDistinct({ fileId: attachmentLink.attachmentId, id: asset.id,
    status: asset.status, replacedBy: asset.replacedByAssetId })
    .from(attachmentLink).innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(and(inArray(attachmentLink.attachmentId, fileIds), eq(attachmentLink.entityKind, "asset"),
      or(isNull(attachmentLink.role), inArray(attachmentLink.role, ASSET_DOCUMENT_ROLES)))).all();
  for (const [fileId, units] of Map.groupBy(rows, row => row.fileId)) {
    const unit = units.length === 1 ? units[0] : null;
    if (unit?.status === "installed" && !unit.replacedBy) hints.set(fileId, unit.id);
  }
  return hints;
}

function fileEquipment(db: Db, fileId: string) {
  return fileEquipmentHints(db, [fileId]).get(fileId) ?? null;
}

function assertVisit(db: Db, visit: PickedVisit) {
  const current = visit.type === "completion"
    ? db.select(workFields).from(completion)
      .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, completion.occurrenceId))
      .where(eq(completion.id, visit.id)).get()
    : db.select({ ...bookingFields, currentBookingId: maintenanceOccurrence.serviceBookingId }).from(serviceBooking)
      .leftJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, serviceBooking.occurrenceId))
      .where(eq(serviceBooking.id, visit.id)).get();
  if (!current || current.updatedAtMs !== visit.updatedAtMs || current.providerId !== visit.providerId ||
      current.occurrenceId !== visit.occurrenceId || current.assetId !== visit.assetId ||
      ("voidedAtMs" in current ? current.voidedAtMs !== null :
        (current.occurrenceId !== null && current.currentBookingId !== visit.id) ||
        current.status === "cancelled" || current.status === "no_show")) {
    throw new HttpError(409, "service_visit_changed");
  }
}

/** Recheck the picker after receipt lookup in the same transaction as the filing.
 * A correction to a historical invoice may retain or detach its original links. */
export function checkServiceSelection(db: Db, values: z.infer<typeof serviceDocumentInput>, selection?: z.infer<typeof serviceSelection>) {
  if (selection?.fileEquipmentId && (!values.attachmentId || values.assetId !== selection.fileEquipmentId ||
      fileEquipment(db, values.attachmentId) !== selection.fileEquipmentId)) {
    throw new HttpError(409, "service_file_changed");
  }
  if (values.expectedVisit || (!values.bookingId && !values.completionId)) return;
  if (values.id) {
    const old = db.select().from(serviceDocument).where(eq(serviceDocument.id, values.id)).get();
    if (old && (!values.assetId || old.assetId === values.assetId) &&
        (!values.bookingId || old.bookingId === values.bookingId) &&
        (!values.completionId || old.completionId === values.completionId)) return;
  }
  const { booking, completion: work } = selection ?? {};
  if (booking && work && booking.occurrenceId !== work.occurrenceId) throw new HttpError(409, "service_visit_changed");
  for (const [type, visitId, visit] of [["booking", values.bookingId, booking], ["completion", values.completionId, work]] as const) {
    if (!visitId) continue;
    if (!visit || visit.type !== type || visit.id !== visitId || (visit.assetId && values.assetId !== visit.assetId)) {
      throw new HttpError(409, "service_visit_changed");
    }
    assertVisit(db, visit);
  }
}

export function saveServiceDocument(db: Db, userId: string, raw: z.input<typeof serviceDocumentInput>) {
  const input = serviceDocumentInput.parse(raw);
  // An invoice can arrive long after the booking changed or work was corrected.
  // Request replay is checked by the action before we check the current visit here.
  const { expectedVisit: visit, id: existingId, expectedUpdatedAtMs, ...values } = input;
  if (visit) {
    const work = visit.type === "completion";
    if (existingId || values.assetId !== visit.assetId ||
        values.completionId !== (work ? visit.id : null) || values.bookingId !== (work ? null : visit.id)) {
      throw new HttpError(409, "service_visit_changed");
    }
    assertVisit(db, visit);
  }
  const checks = [
    input.attachmentId === null || !!db.select().from(attachment).where(eq(attachment.id, input.attachmentId)).get(),
    input.assetId === null || !!db.select().from(asset).where(eq(asset.id, input.assetId)).get(),
    input.bookingId === null || !!db.select().from(serviceBooking).where(eq(serviceBooking.id, input.bookingId)).get(),
    input.completionId === null || !!db.select().from(completion).where(eq(completion.id, input.completionId)).get(),
    input.providerId === null || !!db.select().from(serviceProvider).where(eq(serviceProvider.id, input.providerId)).get(),
  ];
  if (checks.includes(false)) throw new HttpError(404, "document_relationship_not_found");
  const documentId = existingId ?? newId(); const now = Date.now();
  if (existingId) {
    const old = db.select().from(serviceDocument).where(eq(serviceDocument.id, existingId)).get();
    if (!old) throw new HttpError(404, "document_not_found");
    if (old.updatedAtMs !== expectedUpdatedAtMs) throw new HttpError(409, "document_changed");
    db.update(serviceDocument).set({ ...values, updatedBy: userId, updatedAtMs: Math.max(now, old.updatedAtMs + 1) }).where(eq(serviceDocument.id, existingId)).run();
  } else db.insert(serviceDocument).values({ id: documentId, ...values, currency: values.currency ?? "EUR", createdAtMs: now, updatedAtMs: now, createdBy: userId, updatedBy: userId }).run();
  auditDocument(db, userId, "service_document", documentId, existingId ? "updated" : "created");
  return { id: documentId };
}
export function modelLabel(model: EquipmentModel | undefined) {
  const { manufacturer, modelName, modelCode } = model ?? {};
  const name = [manufacturer?.trim(), modelName?.trim()].filter(Boolean).join(" ");
  return modelCode && modelCode.toLowerCase() !== modelName?.trim().toLowerCase()
    ? [name, modelCode].filter(Boolean).join(" · ") : name;
}

export function documentEquipmentTargets(db: Db, ids?: string[], products = equipmentModels(db, ids)) {
  const parent = alias(location, "document_place_parent");
  return db.select({
    id: asset.id, name: asset.name, assignedPlace: asset.locationId, place: location.name,
    placeKind: location.kind, parentPlace: parent.name, parentKind: parent.kind,
    status: asset.status, replacedBy: asset.replacedByAssetId,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(parent, eq(parent.id, location.parentId))
    .where(ids ? inArray(asset.id, ids) : undefined)
    .orderBy(asc(asset.name), asc(location.name), asc(asset.modelName), asc(asset.id)).all()
    .map(row => {
      const source = !row.assignedPlace && row.place ? row.placeKind === "floor" ? "Map level only" : "Room from House" : null;
      const model = modelLabel(products.get(row.id));
      const detail = [source, row.place, row.parentKind === "floor" ? row.parentPlace : null, model].filter(Boolean).join(" · ");
      return { id: row.id, name: row.name, detail, statusLabel: row.replacedBy ? "Replaced" : ASSET_STATUS_LABEL[row.status] };
    });
}

const bookingFields = {
  id: serviceBooking.id, updatedAtMs: serviceBooking.updatedAtMs, providerId: serviceBooking.providerId,
  occurrenceId: serviceBooking.occurrenceId, status: serviceBooking.status, assetId: maintenanceOccurrence.assetId,
};
const workFields = {
  id: completion.id, updatedAtMs: completion.updatedAtMs, providerId: completion.performedByProviderId,
  occurrenceId: completion.occurrenceId, voidedAtMs: completion.voidedAtMs,
  assetId: sql<string | null>`coalesce(${completion.assetId}, ${maintenanceOccurrence.assetId})`,
};

export function serviceRecordTargets(db: Db, visit?: ServiceVisit, fileId?: string) {
  const tz = loadHousehold(db).timezone;
  const bookings = visit?.type === "completion" ? [] : db.select({
    ...bookingFields, currentBookingId: maintenanceOccurrence.serviceBookingId, title: maintenanceOccurrence.title, provider: serviceProvider.name,
    reference: serviceBooking.reference, date: serviceBooking.scheduledLocalDate, atMs: serviceBooking.scheduledStartMs,
  }).from(serviceBooking)
    .innerJoin(serviceProvider, eq(serviceProvider.id, serviceBooking.providerId))
    .leftJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, serviceBooking.occurrenceId))
    .where(visit ? eq(serviceBooking.id, visit.id) : undefined)
    .orderBy(desc(serviceBooking.requestedAtMs), asc(serviceBooking.id)).all();
  const completions = visit?.type === "booking" ? [] : db.select({
    ...workFields, title: maintenanceOccurrence.title, precision: completion.completedAtPrecision,
    date: completion.completedLocalDate, atMs: completion.completedAtMs, outcome: completion.outcome,
  }).from(completion).innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, completion.occurrenceId))
    .where(visit ? eq(completion.id, visit.id) : undefined)
    .orderBy(desc(completion.completedAtMs), asc(completion.id)).all();
  const selected = bookings[0] ?? completions[0];
  const equipment = visit ? (selected?.assetId ? documentEquipmentTargets(db, [selected.assetId]) : []) : documentEquipmentTargets(db);
  const units = new Map(equipment.map(item => [item.id, item]));
  function detail(assetId: string | null) {
    const unit = assetId && units.get(assetId);
    return unit ? [unit.name, unit.detail, unit.statusLabel].filter(Boolean).join(" · ") : undefined;
  }
  function snapshot(type: PickedVisit["type"], row: typeof bookings[number] | typeof completions[number]): PickedVisit | null {
    if ("voidedAtMs" in row ? row.voidedAtMs !== null : row.status === "cancelled" || row.status === "no_show" ||
      (row.occurrenceId !== null && row.currentBookingId !== row.id)) return null;
    return { type, id: row.id, occurrenceId: row.occurrenceId, providerId: row.providerId, assetId: row.assetId, updatedAtMs: row.updatedAtMs };
  }
  return {
    equipment,
    fileEquipmentId: fileId ? fileEquipment(db, fileId) : null,
    expectedVisit: visit && selected?.occurrenceId && snapshot(visit.type, selected) ? {
      ...visit, occurrenceId: selected.occurrenceId, assetId: selected.assetId, providerId: selected.providerId,
      updatedAtMs: selected.updatedAtMs,
    } : undefined,
    providers: db.select({ id: serviceProvider.id, name: serviceProvider.name }).from(serviceProvider).orderBy(asc(serviceProvider.name)).all(),
    bookings: bookings.map(b => ({
      id: b.id, assetId: b.assetId, detail: detail(b.assetId), visit: snapshot("booking", b),
      name: [b.title, b.provider, b.reference, b.atMs !== null ? formatInstant(b.atMs, tz) : b.date ? formatDate(b.date) : "Date not set",
        b.status.replaceAll("_", " ")].filter(Boolean).join(" · "),
    })),
    completions: completions.map(c => ({
      id: c.id, assetId: c.assetId, detail: detail(c.assetId), visit: snapshot("completion", c),
      name: [c.title, recordedWhen(c.precision, c.date, c.atMs, tz), recordedOutcome(c.outcome, c.voidedAtMs)].join(" · "),
    })),
  };
}

export function documentLinkTargets(db: Db, equipment = documentEquipmentTargets(db)) {
  return { equipment, projects: db.select({ id: project.id, name: project.name }).from(project).orderBy(asc(project.name)).all() };
}

/** Caller authenticates and owns writeTx; shared by fresh browser actions and approved MCP requests. */
export function detachDocumentRecord(db:Db,userId:string,linkId:string){
  const link=db.select().from(attachmentLink).where(eq(attachmentLink.id,linkId)).get();
  if(!link)throw new HttpError(404,"document_link_not_found");
  assertPhotoCanDetach(db,link);
  db.delete(attachmentLink).where(eq(attachmentLink.id,linkId)).run();
  auditDocument(db,userId,"attachment_link",linkId,"deleted");return {id:linkId};
}
export function removeServiceDocumentRecord(db:Db,userId:string,id:string){
  const record=db.select().from(serviceDocument).where(eq(serviceDocument.id,id)).get();
  if(!record)throw new HttpError(404,"document_not_found");
  db.delete(projectLink).where(and(eq(projectLink.entityKind,"service_document"),eq(projectLink.entityId,id))).run();
  db.delete(attachmentLink).where(and(eq(attachmentLink.entityKind,"service_document"),eq(attachmentLink.entityId,id))).run();
  db.delete(serviceDocument).where(eq(serviceDocument.id,id)).run();
  auditDocument(db,userId,"service_document",id,"deleted");return {id};
}
