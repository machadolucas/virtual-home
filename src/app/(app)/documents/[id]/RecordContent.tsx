import { locationRecordLinks } from "@/server/queries/houseLocations";
import { eq } from "drizzle-orm";
import { manualFileHints, manualMatches } from "@/server/documents/manualSharing";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { getDb, readTx } from "@/db/client";
import { attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { requireSessionPage } from "@/server/auth/session";
import { documentEquipmentTargets, documentLinkTargets, serviceRecordTargets } from "@/server/documents/service";
import { hasLocalRecognition } from "@/server/documents/recognition";
import { documentTextStatus } from "@/server/documents/text";
import { readServiceRecordName, serviceRecordsUsingFile } from "@/server/queries/documents";
import { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";
import { FileRecords, FileSchedules } from "@/features/documents/FileRecords";
import { currentInstructionsUsingFile } from "@/server/queries/maintenance/procedures";
import { DocumentGallery, DocumentRecordPreview } from "@/features/documents/DocumentViewer";
import { DocumentBack } from "@/features/documents/DocumentBack";
import { DocumentFileBody } from "@/features/documents/DocumentDetails";
import { ServiceDocumentDetails } from "@/features/documents/ServiceDocumentForm";
import { PageHeader, PageScroll } from "@/ui/shell";
export default async function DocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireSessionPage("/documents");
  const { id } = await params; const db = getDb().db;
  const service = db.select().from(serviceDocument).where(eq(serviceDocument.id, id)).get();
  const fileId = service?.attachmentId ?? id;
  const file = db.select().from(attachment).where(eq(attachment.id, fileId)).get();
  const fileName = file?.caption || file?.originalFilename;
  if (!file && !service) return <PageScroll><DocumentBack /><p role="status">This record is unavailable. It may have been removed.</p></PageScroll>;
  const serviceTargets = service ? { ...serviceRecordTargets(db), accountId: session.user.id } : null;
  const links = file ? db.select().from(attachmentLink).where(eq(attachmentLink.attachmentId,file.id)).all() : [];
  const models = !service && file?.kind === "manual" && !links.some(link => link.entityKind === "asset" && link.role !== "close_up")
    ? equipmentModels(db) : null;
  const targets = documentLinkTargets(db, models ? documentEquipmentTargets(db, undefined, models) : serviceTargets?.equipment);
  const modelHints = file && models ? manualFileHints(file, models, targets.equipment) : [];
  const sameModel = file && !service && links.some(link => link.entityKind === "asset" && link.role === "manual")
    ? readTx(db, tx => manualMatches(tx, file.id)) : [];
  const equipment = new Map(targets.equipment.map(item => [item.id, item]));
  const projects = new Map(targets.projects.map(item => [item.id, item]));
  const places = locationRecordLinks(db, links.filter(link => link.entityKind === "location").map(link => link.entityId));
  const relationships = links.map(link => {
    const { id, entityKind, entityId, role } = link;
    if (entityKind === "location") {
      const place = places.get(entityId);
      return { id, role, entityKind, entityId, name: place?.label ?? "Removed location", href: place?.href ?? null };
    }
    const unit = entityKind === "asset" ? equipment.get(entityId) : undefined;
    const item = unit ?? (entityKind === "project" ? projects.get(entityId) : undefined);
    const base = ({ asset: "equipment", project: "projects", occurrence: "tasks", service_document: "documents" } as Record<string, string>)[entityKind];
    const href = entityKind === "completion" ? `/history?completion=${encodeURIComponent(entityId)}`
      : base ? `/${base}/${encodeURIComponent(entityId)}` : null;
    return { id, role, entityKind, entityId, name: item?.name ?? entityKind.replaceAll("_", " "), href,
      detail: unit?.detail, statusLabel: unit?.statusLabel };
  });
  const title = service ? readServiceRecordName(db, service.id) ?? "Service record" : file?.caption || file?.originalFilename || "Document";
  const instructions = file ? currentInstructionsUsingFile(db, file.id) : [];
  return <PageScroll><DocumentBack /><PageHeader title={title} focusTitle={Boolean(service)} />
    <DocumentGallery id={id} />
    {file && <FileRecords key={`${session.user.id}:${id}:${file.id}`} fileId={file.id} fileName={fileName} recordId={id} accountId={session.user.id} original={!service}
      initial={{ instructions, schedules: readSourceSchedules(db, { fileId: file.id }), serviceRecords: service ? [] : serviceRecordsUsingFile(db, file.id) }}>
      <DocumentFileBody file={file} accountId={session.user.id} sameModel={sameModel} modelHints={modelHints}
        targets={targets} links={relationships} serviceRecord={Boolean(service)} textStatus={documentTextStatus(db, file)}>
        <DocumentRecordPreview document={file} recognitionAccountId={hasLocalRecognition() ? session.user.id : undefined}
          manual={file.kind === "manual" || links.some(link => link.entityKind === "asset" && link.role === "manual")}
          instructionsAccountId={service ? undefined : session.user.id} />
        <FileSchedules />
      </DocumentFileBody>
    </FileRecords>}
    {service && serviceTargets && <section className="mt-4"><h2 className="mb-3 font-medium">Service record</h2><ServiceDocumentDetails record={service} targets={serviceTargets} attachmentName={fileName} /></section>}
  </PageScroll>;
}
