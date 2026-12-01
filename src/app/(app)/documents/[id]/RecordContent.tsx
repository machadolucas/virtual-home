import Link from "next/link";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { attachment, attachmentLink, serviceDocument } from "@/db/schema";
import { requireSessionPage } from "@/server/auth/session";
import { documentLinkTargets, serviceRecordTargets } from "@/server/documents/service";
import { readDocumentText } from "@/server/documents/text";
import { DocumentRecordPreview } from "@/features/documents/DocumentViewer";
import { DocumentDetails, DocumentRelationships } from "@/features/documents/DocumentDetails";
import { ServiceDocumentDetails } from "@/features/documents/ServiceDocumentForm";
import { ServiceRecordCreator } from "@/features/documents/ServiceRecordCreator";
import { PageHeader, PageScroll } from "@/ui/shell";
export default async function DocumentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<{gallery?:string}> }) {
  await requireSessionPage("/documents");
  const { id } = await params; const db = getDb().db;
  const service = db.select().from(serviceDocument).where(eq(serviceDocument.id, id)).get();
  const fileId = service?.attachmentId ?? id;
  const file = db.select().from(attachment).where(eq(attachment.id, fileId)).get();
  if (!file && !service) return <p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p>;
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
  return <PageScroll><Link href="/documents" className="text-sm text-accent-text">← Documents</Link><PageHeader title={service?.documentNo || file?.caption || file?.originalFilename || service?.kind || "Document"} />
    {galleryIndex>=0 && gallery.length>1 && <nav aria-label="Document gallery" className="flex gap-3">{galleryIndex>0 && <Link scroll={false} href={`/documents/${gallery[galleryIndex-1]}?gallery=${encodeURIComponent(gallery.join(","))}`}>Previous file</Link>}<span>{galleryIndex+1} / {gallery.length}</span>{galleryIndex<gallery.length-1 && <Link scroll={false} href={`/documents/${gallery[galleryIndex+1]}?gallery=${encodeURIComponent(gallery.join(","))}`}>Next file</Link>}</nav>}
    {file && <div className="space-y-4"><DocumentRecordPreview document={file} /><DocumentDetails file={file} targets={availableTargets} textStatus={readDocumentText(db,file.id).status} />
      {links.length > 0 && <section><h2 className="font-medium">Linked records</h2><DocumentRelationships fileId={file.id} links={links.map(link => { const item = link.entityKind === "asset" ? targets.equipment.find(t=>t.id===link.entityId) : link.entityKind === "project" ? targets.projects.find(t=>t.id===link.entityId) : undefined; const base = ({asset:"equipment",project:"projects",occurrence:"tasks",service_document:"documents",completion:"history",location:"house"} as Record<string,string>)[link.entityKind]; return {id:link.id,equipmentId:link.entityKind === "asset" ? link.entityId : null,role:link.role,name:item?.name ?? link.entityKind.replaceAll("_"," "),href:base ? base === "history" ? `/history?completion=${link.entityId}` : base === "house" ? `/house?location=${link.entityId}` : `/${base}/${link.entityId}` : null};})} /></section>}
    </div>}
    {service && serviceTargets && <section className="mt-4"><h2 className="mb-3 font-medium">Service record</h2><ServiceDocumentDetails record={service} targets={serviceTargets} /></section>}
    {!service && file && <div className="mt-4"><ServiceRecordCreator attachmentId={file.id} /></div>}
  </PageScroll>;
}
