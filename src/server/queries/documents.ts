import "server-only";

import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { documentText } from "@/db/schema/documentText";
import { EXTRACTOR_VERSION } from "@/server/documents/text";

const PAGE_SIZE = 40;

export function documentFormat(mime: string) {
  if (mime === "application/pdf") return "PDF";
  return mime.startsWith("image/") ? "Image" : "File";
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
  const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const textMatches = new Set(query ? db.select({ id: documentText.attachmentId }).from(documentText)
    .innerJoin(attachment, eq(attachment.id, documentText.attachmentId))
    .where(sql`${documentText.sha256} = ${attachment.sha256}
      AND ${documentText.extractorVersion} = ${EXTRACTOR_VERSION}
      AND ${documentText.status} IN ('ready','truncated') AND ${documentText.pagesJson} LIKE ${pattern} ESCAPE '\\'`)
    .all().map(({ id }) => id) : []);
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
