import "server-only";

import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { EXTRACTOR_VERSION } from "@/server/documents/text";

const PAGE_SIZE = 40;

export function documentFormat(mime: string) {
  if (mime === "application/pdf") return "PDF";
  return mime.startsWith("image/") ? "Image" : "File";
}

/** Search extracted page text and retain the first page that actually contains the phrase. */
export function matchingPdfPages(query: string) {
  const like = (value: string) => `%${value.replace(/[\\%_]/g, char => `\\${char}`)}%`;
  // The cheap whole-cache check runs before SQLite expands the pages. A JSON-encoded
  // quote or backslash in the cache still corresponds to a literal character on a page.
  const encoded = JSON.stringify(query).slice(1, -1);
  return sql`
    SELECT dt.attachment_id AS id, MIN(p.value ->> '$.page') AS matchPage
    FROM document_text dt JOIN attachment a ON a.id = dt.attachment_id AND a.sha256 = dt.sha256
    CROSS JOIN json_each(dt.pages_json) p
    WHERE dt.extractor_version = ${EXTRACTOR_VERSION} AND dt.status IN ('ready','truncated')
      AND dt.pages_json LIKE ${like(encoded)} ESCAPE '\\'
      AND (p.value ->> '$.text') LIKE ${like(query)} ESCAPE '\\'
    GROUP BY dt.attachment_id
  `;
}

type EquipmentReference = {
  id: string;
  name: string;
  manufacturer: string | null;
  modelName: string | null;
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

/** A single read of equipment links serves display, manual classification, and search. */
function equipmentByFile(db: Db) {
  const links = db.select({
    attachmentId: attachmentLink.attachmentId,
    role: attachmentLink.role,
    id: asset.id,
    name: asset.name,
    manufacturer: asset.manufacturer,
    modelName: asset.modelName,
  }).from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(eq(attachmentLink.entityKind, "asset"))
    .orderBy(asc(asset.name), asc(asset.id))
    .all();

  const byFile = new Map<string, { manual: boolean; equipment: Map<string, EquipmentReference> }>();
  for (const { attachmentId, role, ...equipment } of links) {
    const entry = byFile.get(attachmentId) ?? { manual: false, equipment: new Map() };
    entry.manual ||= role === "manual";
    entry.equipment.set(equipment.id, equipment);
    byFile.set(attachmentId, entry);
  }
  return byFile;
}

export function readDocumentLibrary(db: Db, options: { query: string; manualsOnly: boolean; page: number }) {
  const { query, manualsOnly } = options;
  const byFile = equipmentByFile(db);
  const pageHits = query ? db.all<{ id: string; matchPage: number }>(matchingPdfPages(query)) : [];
  const textMatches = new Map(pageHits.map(hit => [hit.id, hit.matchPage]));
  const needle = query.toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(needle);
  const rows: LibraryRow[] = [];

  const files = db.select({
    id: attachment.id, originalFilename: attachment.originalFilename, caption: attachment.caption,
    mime: attachment.mime, hasWebCopy: attachment.hasWebCopy,
    kind: attachment.kind, createdAtMs: attachment.createdAtMs,
  }).from(attachment).all();
  for (const { kind, createdAtMs, ...file } of files) {
    const links = byFile.get(file.id);
    const manual = kind === "manual" || Boolean(links?.manual);
    if (manualsOnly && !manual) continue;

    const name = file.caption || file.originalFilename;
    const info = documentFormat(file.mime);
    const equipment = [...(links?.equipment.values() ?? [])];
    if (!textMatches.has(file.id) &&
        !matches([file.caption, file.originalFilename, info, manual ? "Manual" : ""].join(" ")) &&
        !equipment.some((item) => matches([item.name, item.manufacturer, item.modelName].join(" ")))) continue;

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

  if (!manualsOnly) {
    for (const record of db.select().from(serviceDocument).all()) {
      const name = record.documentNo || record.kind.replaceAll("_", " ");
      const info = [record.kind, record.issuedOn, record.notes].filter(Boolean).join(" · ");
      if (!matches(`${name} ${info}`)) continue;
      rows.push({ id: record.id, name, info, timestamp: record.createdAtMs });
    }
  }

  rows.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
  const lastPage = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, options.page), lastPage);
  return { rows: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: rows.length, page, lastPage };
}
