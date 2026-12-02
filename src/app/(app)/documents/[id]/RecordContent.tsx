import { locationRecordLinks } from "@/server/queries/houseLocations";
import Link from "next/link";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { requireSessionPage } from "@/server/auth/session";
import { documentLinkTargets, serviceRecordTargets } from "@/server/documents/service";
import { readDocumentText } from "@/server/documents/text";
import { readServiceRecordName } from "@/server/queries/documents";
import { currentInstructionsUsingFile } from "@/server/queries/maintenance/procedures";
import { DocumentRecordPreview } from "@/features/documents/DocumentViewer";
import { DocumentBack } from "@/features/documents/DocumentBack";
import { DocumentDetails, DocumentRelationships } from "@/features/documents/DocumentDetails";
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
  const linkedTargets = new Set(links.map(link => `${link.entityKind}:${link.entityId}`));
  const availableTargets = {
    equipment: targets.equipment.filter(item => !linkedTargets.has(`asset:${item.id}`)),
    projects: targets.projects.filter(item => !linkedTargets.has(`project:${item.id}`)),
  };
  const places = locationRecordLinks(db, links.filter(link => link.entityKind === "location").map(link => link.entityId));
  const relationships = links.map(link => {
    const { id, entityKind, entityId, role } = link;
    if (entityKind === "location") {
      const place = places.get(entityId);
      return { id, role, equipmentId: null, name: place?.label ?? "Removed location", href: place?.href ?? null };
    }
    const item = entityKind === "asset" ? targets.equipment.find(target => target.id === entityId)
      : entityKind === "project" ? targets.projects.find(target => target.id === entityId) : undefined;
    const base = ({ asset: "equipment", project: "projects", occurrence: "tasks", service_document: "documents" } as Record<string, string>)[entityKind];
    const href = entityKind === "completion" ? `/history?completion=${encodeURIComponent(entityId)}`
      : base ? `/${base}/${encodeURIComponent(entityId)}` : null;
    return { id, role, equipmentId: entityKind === "asset" ? entityId : null, name: item?.name ?? entityKind.replaceAll("_", " "), href };
  });
  const title = service ? readServiceRecordName(db, service.id) ?? "Service record" : file?.caption || file?.originalFilename || "Document";
  const instructions = file ? currentInstructionsUsingFile(db, file.id) : [];
  return <PageScroll><DocumentBack /><PageHeader title={title} />
    {galleryIndex>=0 && gallery.length>1 && <nav aria-label="Document gallery" className="flex gap-3">{galleryIndex>0 && <Link scroll={false} href={`/documents/${gallery[galleryIndex-1]}?gallery=${encodeURIComponent(gallery.join(","))}`}>Previous file</Link>}<span>{galleryIndex+1} / {gallery.length}</span>{galleryIndex<gallery.length-1 && <Link scroll={false} href={`/documents/${gallery[galleryIndex+1]}?gallery=${encodeURIComponent(gallery.join(","))}`}>Next file</Link>}</nav>}
    {file && <div className="space-y-4"><DocumentRecordPreview document={file} instructionsAccountId={service ? undefined : session.user.id} />
      {instructions.length > 0 && <section aria-label="Instructions using this file">
        <h2 className="font-medium">Instructions using this file</h2>
        <ul>{instructions.map(item => <li key={item.id}>
          <Link href={`/procedures/${item.id}`} scroll={false} className="inline-flex min-h-11 items-center text-accent-text underline">
            {item.title}
          </Link>
        </li>)}</ul>
      </section>}
      <DocumentDetails file={file} targets={availableTargets} textStatus={readDocumentText(db,file.id).status} />
      {relationships.length > 0 && <section><h2 className="font-medium">Linked records</h2>
        <DocumentRelationships fileId={file.id} links={relationships} /></section>}
    </div>}
    {service && serviceTargets && <section className="mt-4"><h2 className="mb-3 font-medium">Service record</h2><ServiceDocumentDetails record={service} targets={serviceTargets} /></section>}
    {!service && file && <div className="mt-4"><ServiceRecordCreator attachmentId={file.id} /></div>}
  </PageScroll>;
}
