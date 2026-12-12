import "server-only";

import { asc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink } from "@/db/schema";
import { collapsePdfWhitespace } from "@/domain/pdfText";
import { EXTRACTOR_VERSION } from "@/server/documents/text";
import { documentEquipmentTargets } from "@/server/documents/service";
import { HOUSE_DOCUMENT_LABELS, HOUSE_DOCUMENT_TERMS, type HouseDocumentType } from "@/domain/houseDocuments";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";

const PAGE_SIZE = 40;

export function documentFormat(mime: string) {
  if (mime === "application/pdf") return "PDF";
  return mime.startsWith("image/") ? "Image" : "File";
}

/** Search extracted page text and retain the first page that actually contains the phrase. */
export function matchingPdfPages(query: string, drawing?: HouseDocumentType) {
  const like = (value: string) => `%${value.replace(/[\\%_]/g, char => `\\${char}`)}%`;
  const phrase = collapsePdfWhitespace(query);
  // A single literal word survives JSON encoding and page wrapping. Check the longest first
  // so unrelated files never need their pages expanded or their text normalized.
  const anchor = phrase.split(" ").reduce((longest, word) => word.length > longest.length ? word : longest);
  const encoded = JSON.stringify(anchor).slice(1, -1);
  const pageText = sql`p.value ->> '$.text'`;
  const searchableText = phrase.includes(" ") ? sql`pdf_phrase_text(${pageText})` : pageText;
  return sql`
    SELECT dt.attachment_id AS id, MIN(p.value ->> '$.page') AS matchPage
    FROM document_text dt JOIN attachment a ON a.id = dt.attachment_id AND a.sha256 = dt.sha256
    CROSS JOIN json_each(dt.pages_json) p
    WHERE dt.extractor_version = ${EXTRACTOR_VERSION} AND dt.status IN ('ready','truncated')
      ${drawing ? sql`AND a.house_document_type = ${drawing}` : sql.empty()}
      AND dt.pages_json LIKE ${like(encoded)} ESCAPE '\\'
      AND (${searchableText}) LIKE ${like(phrase)} ESCAPE '\\'
    GROUP BY dt.attachment_id
  `;
}

type EquipmentReference = {
  id: string;
  name: string;
};
type LibraryFile = Pick<typeof attachment.$inferSelect, "id" | "originalFilename" | "caption" | "mime" | "hasWebCopy">;
type LibraryRow = {
  id: string;
  name: string;
  info: string;
  timestamp: number;
  file?: LibraryFile;
  manual?: boolean;
  matchPage?: number;
  equipmentNames?: string[];
};

/** Match all clues on the same unit, even for manuals shared across several rooms.
 * Both search surfaces use the filing picker's product and room information. */
export function matchingDocumentEquipment(db: Db, query: string, ids?: string[]) {
  const units = ids ?? db.selectDistinct({ id: attachmentLink.entityId }).from(attachmentLink)
    .where(eq(attachmentLink.entityKind, "asset")).all().map(row => row.id);
  const terms = searchTerms(query);
  if (!units.length || !terms.length) return new Set<string>();
  return new Set(documentEquipmentTargets(db, units).filter(unit =>
    matchesSearchTerms(terms, [unit.name, unit.detail])).map(unit => unit.id));
}

/** A single read of equipment links serves display, manual classification, and search. */
function equipmentByFile(db: Db, targetEquipmentId?: string) {
  const links = db.select({
    attachmentId: attachmentLink.attachmentId,
    role: attachmentLink.role,
    id: asset.id,
    name: asset.name,
  }).from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(eq(attachmentLink.entityKind, "asset"))
    .orderBy(asc(asset.name), asc(asset.id))
    .all();

  const byFile = new Map<string, { manual: boolean; filedOnTarget: boolean; equipment: Map<string, EquipmentReference> }>();
  for (const { attachmentId, role, ...equipment } of links) {
    const entry = byFile.get(attachmentId) ?? { manual: false, filedOnTarget: false, equipment: new Map() };
    entry.manual ||= role === "manual";
    entry.filedOnTarget ||= equipment.id === targetEquipmentId && role !== "close_up";
    entry.equipment.set(equipment.id, equipment);
    byFile.set(attachmentId, entry);
  }
  return byFile;
}

type FileFilters = { manualsOnly: boolean; filesForEquipmentId?: string; houseOnly?: boolean; drawing?: HouseDocumentType };

function readLibraryFiles(db: Db, query: string, filters: FileFilters) {
  const { manualsOnly, filesForEquipmentId, houseOnly } = filters;
  const drawing = houseOnly ? filters.drawing : undefined;
  const byFile = equipmentByFile(db, filesForEquipmentId);
  const equipmentHits = query && matchingDocumentEquipment(db, query,
    [...new Set([...byFile.values()].flatMap(row => [...row.equipment.keys()]))]);
  const pageHits = query ? db.all<{ id: string; matchPage: number }>(matchingPdfPages(query, drawing)) : [];
  const textMatches = new Map(pageHits.map(hit => [hit.id, hit.matchPage]));
  const needle = query.toLocaleLowerCase();
  const terms = searchTerms(query);
  const matches = (text: string) => text.toLocaleLowerCase().includes(needle);
  const rows: LibraryRow[] = [];

  const files = db.select({
    id: attachment.id, originalFilename: attachment.originalFilename, caption: attachment.caption,
    mime: attachment.mime, hasWebCopy: attachment.hasWebCopy,
    kind: attachment.kind, houseDocumentType: attachment.houseDocumentType, createdAtMs: attachment.createdAtMs,
  }).from(attachment).where(drawing ? eq(attachment.houseDocumentType, drawing) : houseOnly ? isNotNull(attachment.houseDocumentType) : undefined).all();
  for (const { kind, createdAtMs, houseDocumentType, ...file } of files) {
    const links = byFile.get(file.id);
    if (filesForEquipmentId && (links?.filedOnTarget ||
        (file.mime !== "application/pdf" && !file.mime.startsWith("image/")))) continue;
    const manual = kind === "manual" || Boolean(links?.manual);
    if (manualsOnly && !manual) continue;

    const name = file.caption || file.originalFilename;
    const filing = houseDocumentType === "general" ? "House document" : houseDocumentType ? HOUSE_DOCUMENT_LABELS[houseDocumentType] : null;
    const info = [documentFormat(file.mime), filing].filter(Boolean).join(" · ");
    const equipment = [...(links?.equipment.values() ?? [])];
    if (!textMatches.has(file.id) &&
        !(houseDocumentType && matchesSearchTerms(terms, [file.caption, file.originalFilename, HOUSE_DOCUMENT_TERMS[houseDocumentType]])) &&
        !matches([file.caption, file.originalFilename, info, manual ? "Manual" : ""].join(" ")) &&
        !(equipmentHits && equipment.some(item => equipmentHits.has(item.id)))) continue;

    rows.push({
      id: file.id,
      name,
      info,
      timestamp: createdAtMs,
      file,
      manual,
      matchPage: textMatches.get(file.id),
      equipmentNames: equipment.map((item) => item.name),
    });
  }

  return rows;
}

// Every join is to one primary key, so a record linked in several places still appears once.
export const serviceRecordIndex = sql`
  SELECT id, attachmentId, createdAtMs, issuedOn, equipmentId, bookingId, completionId, issuerId, bookedId, performerId, coalesce(documentNo, concat_ws(' · ', kind, subject)) AS name,
    concat_ws(' · ', CASE WHEN documentNo IS NOT NULL THEN kind END,
      CASE WHEN documentNo IS NOT NULL OR equipment IS NOT subject THEN equipment END,
      nullif(concat_ws(' ', manufacturer, model), ''),
      CASE WHEN provider IS NOT subject OR documentNo IS NOT NULL THEN provider END,
      visit, work, issuedOn, notes) AS info,
    concat_ws(' ', kind, equipment, manufacturer, model, provider, visit, work, filename, caption, issuedOn, notes) AS searchText
  FROM (
    SELECT s.id, s.attachment_id AS attachmentId, s.created_at_ms AS createdAtMs, nullif(s.document_no, '') AS documentNo,
      upper(substr(s.kind, 1, 1)) || substr(s.kind, 2) AS kind,
      coalesce(e.name, wt.title, vt.title, p.name, vp.name, wp.name, f.caption, f.original_filename) AS subject,
      b.id AS bookingId, c.id AS completionId, p.id AS issuerId, vp.id AS bookedId, wp.id AS performerId,
      e.id AS equipmentId, e.name AS equipment, e.manufacturer, e.model_name AS model, p.name AS provider,
      CASE WHEN b.id IS NOT NULL THEN 'Visit: ' || concat_ws(' · ', vt.title, vp.name, nullif(b.reference,'')) END AS visit,
      CASE WHEN c.id IS NOT NULL THEN 'Work: ' || concat_ws(' · ', wt.title, wp.name) END AS work,
      f.original_filename AS filename, f.caption, s.issued_on AS issuedOn, nullif(s.notes,'') AS notes
    FROM service_document s
    LEFT JOIN service_provider p ON p.id = s.provider_id
    LEFT JOIN service_booking b ON b.id = s.booking_id
    LEFT JOIN service_provider vp ON vp.id = b.provider_id
    LEFT JOIN maintenance_occurrence vt ON vt.id = b.occurrence_id
    LEFT JOIN completion c ON c.id = s.completion_id
    LEFT JOIN maintenance_occurrence wt ON wt.id = c.occurrence_id
    LEFT JOIN service_provider wp ON wp.id = c.performed_by_provider_id
    LEFT JOIN asset e ON e.id = coalesce(s.asset_id, c.asset_id, wt.asset_id, vt.asset_id)
    LEFT JOIN attachment f ON f.id = s.attachment_id
  )
`;

export function visitPaperwork(db: Db, visit: { type: "booking" | "completion"; id: string }) {
  const match = visit.type === "booking" ? sql`bookingId = ${visit.id}` : sql`completionId = ${visit.id}`;
  return db.all<{ id: string; name: string; info: string }>(sql`
    SELECT id, name, info FROM (${serviceRecordIndex}) WHERE ${match}
    ORDER BY issuedOn DESC, createdAtMs DESC, id
  `);
}

export function providerPaperwork(db: Db, id: string) {
  return db.all<{ id: string; name: string; relation: string }>(sql`
    SELECT id, name, concat_ws(' · ',
      CASE WHEN issuerId = ${id} THEN 'Document provider' END,
      CASE WHEN bookedId = ${id} THEN 'Booked visit' END,
      CASE WHEN performerId = ${id} THEN 'Performed work' END) AS relation
    FROM (${serviceRecordIndex}) WHERE ${id} IN (issuerId, bookedId, performerId)
    ORDER BY issuedOn DESC, createdAtMs DESC, id
  `);
}

export function equipmentServicePaperwork(db: Db, equipmentId: string) {
  return db.all<{ id: string; name: string; info: string }>(sql`
    SELECT id, name, info FROM (${serviceRecordIndex}) WHERE equipmentId = ${equipmentId}
    ORDER BY issuedOn DESC, createdAtMs DESC, id
  `);
}

export function serviceRecordsUsingFile(db: Db, fileId: string) {
  return db.all<{ id: string; name: string; info: string }>(sql`
    SELECT id, name, info FROM (${serviceRecordIndex}) WHERE attachmentId = ${fileId}
    ORDER BY issuedOn DESC, createdAtMs DESC, id
  `);
}

export function readServiceRecordName(db: Db, id: string) {
  return db.get<{ name: string }>(sql`SELECT name FROM (${serviceRecordIndex}) WHERE id = ${id}`)?.name;
}

export function readDocumentLibrary(db: Db, options: FileFilters & { query: string; serviceOnly?: boolean; page: number }) {
  const { query, manualsOnly, serviceOnly } = options;
  const rows = serviceOnly ? [] : readLibraryFiles(db, query, options);
  if (!manualsOnly && !options.houseOnly && !options.filesForEquipmentId) {
    const needle = query.toLocaleLowerCase();
    for (const record of db.all<{ id: string; name: string; info: string; searchText: string; createdAtMs: number }>(serviceRecordIndex)) {
      if (!`${record.name} ${record.searchText}`.toLocaleLowerCase().includes(needle)) continue;
      rows.push({ id: record.id, name: record.name, info: record.info, timestamp: record.createdAtMs });
    }
  }

  return paginateLibraryRows(rows, options.page);
}

/** Source files only: a service-record ID is never an attachment. */
export function referenceFilePage(db: Db, query: string, page: number) {
  const result = paginateLibraryRows(readLibraryFiles(db, query, { manualsOnly: false }), page);
  return {
    page: result.page, lastPage: result.lastPage,
    files: result.rows.flatMap(row => row.file ? [{
      id: row.id, name: row.name, filename: row.file.originalFilename,
      equipment: row.equipmentNames ?? [], matchPage: row.matchPage ?? null,
    }] : []),
  };
}

function paginateLibraryRows(rows: LibraryRow[], requestedPage: number) {
  rows.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
  const lastPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), lastPage);
  return { rows: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: rows.length, page, lastPage };
}
