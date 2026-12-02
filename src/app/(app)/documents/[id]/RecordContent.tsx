import { locationRecordLinks } from "@/server/queries/houseLocations";
import Link from "next/link";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { requireSessionPage } from "@/server/auth/session";
import { documentLinkTargets, serviceRecordTargets } from "@/server/documents/service";
import { hasLocalRecognition } from "@/server/documents/recognition";
import { readDocumentText } from "@/server/documents/text";
import { readServiceRecordName } from "@/server/queries/documents";
import { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";
import { FileSchedules } from "@/features/documents/FileSchedules";
import { currentInstructionsUsingFile } from "@/server/queries/maintenance/procedures";
import { DocumentRecordPreview } from "@/features/documents/DocumentViewer";
import { DocumentBack } from "@/features/documents/DocumentBack";
import { DocumentFileBody } from "@/features/documents/DocumentDetails";
import { ServiceDocumentDetails } from "@/features/documents/ServiceDocumentForm";
import { ServiceRecordCreator } from "@/features/documents/ServiceRecordCreator";
import { PageHeader, PageScroll } from "@/ui/shell";
export default async function DocumentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<{gallery?:string}> }) {
  const session = await requireSessionPage("/documents");
  const { id } = await params; const db = getDb().db;
  const service = db.select().from(serviceDocument).where(eq(serviceDocument.id, id)).get();
  const fileId = service?.attachmentId ?? id;
  const file = db.select().from(attachment).where(eq(attachment.id, fileId)).get();
  if (!file && !service) return <PageScroll><DocumentBack /><p role="status">This record is unavailable. It may have been removed.</p></PageScroll>;
  const query=await searchParams;
  const gallery=(query?.gallery??"").split(",").filter(Boolean).slice(0,100);
  const galleryIndex=gallery.indexOf(id);
  const serviceTargets = service ? serviceRecordTargets(db) : null;
  const targets = documentLinkTargets(db, serviceTargets?.equipment);
  const links = file ? db.select().from(attachmentLink).where(eq(attachmentLink.attachmentId,file.id)).all() : [];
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
  const schedules = file ? readSourceSchedules(db, { fileId: file.id }) : [];
  const instructions = file ? currentInstructionsUsingFile(db, file.id) : [];
  return <PageScroll><DocumentBack /><PageHeader title={title} />
    {galleryIndex>=0 && gallery.length>1 && <nav aria-label="Document gallery" className="flex gap-3">{galleryIndex>0 && <Link scroll={false} href={`/documents/${gallery[galleryIndex-1]}?gallery=${encodeURIComponent(gallery.join(","))}`}>Previous file</Link>}<span>{galleryIndex+1} / {gallery.length}</span>{galleryIndex<gallery.length-1 && <Link scroll={false} href={`/documents/${gallery[galleryIndex+1]}?gallery=${encodeURIComponent(gallery.join(","))}`}>Next file</Link>}</nav>}
    {file && <DocumentFileBody key={`${session.user.id}:${file.id}`} file={file} accountId={session.user.id}
      targets={targets} links={relationships} serviceRecord={Boolean(service)} textStatus={readDocumentText(db,file.id).status}>
      <DocumentRecordPreview document={file} recognitionAccountId={hasLocalRecognition() ? session.user.id : undefined}
        instructionsAccountId={service ? undefined : session.user.id} />
      <FileSchedules initial={schedules} fileId={file.id} recordId={id} accountId={session.user.id} />
      {instructions.length > 0 && <section aria-label="Instructions using this file">
        <h2 className="font-medium">Instructions using this file</h2>
        <ul>{instructions.map(item => <li key={item.id}>
          <Link href={`/procedures/${item.id}`} scroll={false} className="inline-flex min-h-11 items-center text-accent-text underline">
            {item.title}
          </Link>
        </li>)}</ul>
      </section>}
    </DocumentFileBody>}
    {service && serviceTargets && <section className="mt-4"><h2 className="mb-3 font-medium">Service record</h2><ServiceDocumentDetails record={service} targets={serviceTargets} /></section>}
    {!service && file && <div className="mt-4"><ServiceRecordCreator attachmentId={file.id} /></div>}
  </PageScroll>;
}
