"use client";

import { useEffect, useId, useRef, useState, useTransition, type PointerEvent, type ReactNode } from "react";
import { RecognitionControl, useDocumentRecognition } from "./DocumentRecognition";
import { useNameplateReview } from "./NameplateContext";
import { PdfThumbnail } from "./PdfThumbnail";
import { PdfSearchMarks } from "./PdfSearchMarks";
import { SelectablePassage } from "./SelectablePassage";
import { FileScheduleAction, PageReminders } from "./FileScheduleAction";
import type { ScheduleExcerptSource } from "@/features/maintenance/ScheduleExcerpt";
import { collapsePdfWhitespace } from "@/domain/pdfText";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { FullscreenSurface, FullscreenButton } from "@/ui/FullscreenSurface";
import { Button, IconButton } from "@/ui";
import { ChevronLeft, ChevronRight } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { Route } from "next";
import "pdfjs-dist/web/pdf_viewer.css";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { FileInstructionDrafts } from "@/features/maintenance/NewProcedureButton";

const ManualMaintenance = dynamic(() => import("./ManualMaintenance").then(mod => mod.ManualMaintenance));
const NewProcedureButton = dynamic(() => import("@/features/maintenance/NewProcedureButton").then(mod => mod.NewProcedureButton));

export type PreviewDocument = { id: string; originalFilename?: string; caption?: string | null; mime?: string; hasWebCopy?: boolean };

/** Private files stay behind the session-authenticated attachment endpoint. */
export function DocumentRecordPreview({ document, instructionsAccountId, recognitionAccountId, manual }: { document: PreviewDocument; instructionsAccountId?: string; recognitionAccountId?: string; manual?: boolean }) {
  const [fileDrafts] = useState<FileInstructionDrafts>(() => new Map());
  // Read the active link even if this record already has a parked metadata draft.
  const pathname = usePathname();
  const router = useRouter();
  const [turningPage, startPageTurn] = useTransition();
  const params = useSearchParams();
  const pages = params.getAll("page");
  const terms = params.getAll("find");
  const initialFind = terms.length === 1 ? terms[0]?.trim().slice(0, 200) ?? "" : "";
  const requested = pages.length === 1 && /^\d+$/.test(pages[0] ?? "") ? Number(pages[0]) : 1;
  const initialPage = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
  function goToPage(page: number) {
    const url = new URL(window.location.href);
    if (url.pathname !== `/documents/${encodeURIComponent(document.id)}`) return;
    url.searchParams.set("page", String(page));
    // Keep the gallery, origin and guard while replacing this history entry.
    startPageTurn(() => router.replace(`${url.pathname}${url.search}${url.hash}` as Route, { scroll: false }));
  }
  return <>
    {manual && document.mime === "application/pdf" && instructionsAccountId &&
      <ManualMaintenance key={JSON.stringify([instructionsAccountId, document.id])} accountId={instructionsAccountId} fileId={document.id} goToPage={goToPage} />}
    <DocumentPreview key={JSON.stringify([instructionsAccountId, recognitionAccountId, document.id, initialFind])} document={document} initialFind={initialFind} initialPage={initialPage} turningPage={turningPage} onPageChange={pathname === `/documents/${encodeURIComponent(document.id)}` ? goToPage : undefined} instructionsAccountId={instructionsAccountId} recognitionAccountId={recognitionAccountId} fileDrafts={fileDrafts} />
  </>;
}

type PreviewProps = { document: PreviewDocument; compact?: boolean; initialFind?: string; initialPage?: number; turningPage?: boolean; onPageChange?: (page: number) => void; instructionsAccountId?: string; recognitionAccountId?: string; fileDrafts?: FileInstructionDrafts };
export function DocumentPreview(props: PreviewProps) {
  const active=useRecordActivity();
  return active ? <ActiveDocumentPreview {...props}/> : <div aria-hidden="true" className="h-20 rounded-lg bg-surface-2"/>;
}
function ActiveDocumentPreview({ document, compact = false, initialFind = "", initialPage = 1, turningPage = false, onPageChange, instructionsAccountId, recognitionAccountId, fileDrafts }: PreviewProps) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [mime, setMime] = useState(document.mime ?? "");
  const [error, setError] = useState("");
  const [localPage, setLocalPage] = useState(initialPage);
  const requestedPage = onPageChange || compact ? initialPage : localPage;
  const page = pdf ? Math.min(requestedPage, pdf.numPages) : requestedPage;
  const setPage = onPageChange ?? setLocalPage;
  const [renderedPage, setRenderedPage] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [tools, setTools] = useState<"find" | "view" | null>(initialFind ? "find" : null);
  const toolId = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initialFind);
  const [matchPhrase, setMatchPhrase] = useState(initialFind);
  const findRequest = useRef<AbortController | null>(null);
  useEffect(() => () => findRequest.current?.abort(), [pdf, page, query, tools]);
  const [searching, setSearching] = useState(false);
  const [searchStatus, setSearchStatus] = useState("");
  const pan = useRef<{x:number;y:number;left:number;top:number} | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  const [passagePage, setPassagePage] = useState<{ page: number; text: string; spans: HTMLElement[] } | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver(entries => setWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const url = `/api/attachments/${encodeURIComponent(document.id)}`;
  useEffect(() => {
    if (document.mime) return;
    const controller = new AbortController();
    void fetch(url, { method: "HEAD", signal: controller.signal }).then(r => {
      if (!r.ok) throw new Error("Could not open this file. Try signing in again.");
      setMime(r.headers.get("content-type") ?? "");
    }).catch(e => { if (!controller.signal.aborted) setError(String(e.message)); });
    return () => controller.abort();
  }, [document.mime, url]);
  useEffect(() => {
    if (!mime.includes("pdf")) return;
    let cancelled = false;
    let destroy: (() => void) | undefined;
    void import("pdfjs-dist").then(async lib => {
      if (cancelled) return;
      lib.GlobalWorkerOptions.workerSrc = "/api/pdf-worker";
      const task = lib.getDocument({ url });
      destroy = () => { void task.destroy(); };
      const doc = await task.promise;
      if (!cancelled) setPdf(doc);
    }).catch(e => { if (!cancelled) setError(e.name === "PasswordException" ? "This PDF is password-protected. Download it to open with its password." : "This PDF could not be displayed. You can still download the original."); });
    return () => { cancelled = true; destroy?.(); };
  }, [mime, url]);
  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    let cancel: (() => void) | undefined;
    void pdf.getPage(page).then(async p => {
      if (cancelled || !canvas.current || !container.current || container.current.clientWidth <= 24) return;
      const pageRotation = (p.rotate + rotation) % 360;
      const base = p.getViewport({ scale: 1, rotation: pageRotation });
      const scale = Math.min(2, (container.current.clientWidth - 24) / base.width) * zoom;
      const viewport = p.getViewport({ scale, rotation: pageRotation });
      const target = canvas.current;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      target.width = Math.round(viewport.width * ratio);
      target.height = Math.round(viewport.height * ratio);
      target.style.width = `${viewport.width}px`;
      target.style.height = `${viewport.height}px`;
      const task = p.render({ canvas: target, viewport, transform: ratio === 1 ? undefined : [ratio,0,0,ratio,0,0] });
      cancel = () => task.cancel();
      await task.promise;
      if (!cancelled) { setError(""); setRenderedPage(page); }
      if (cancelled || compact || !textLayer.current) return;
      textLayer.current.replaceChildren();
      const lib = await import("pdfjs-dist");
      const content = await p.getTextContent();
      if (cancelled || !textLayer.current) return;
      const layer = textLayer.current;
      // The standalone layer needs the viewport variables normally supplied by PDF.js's page wrapper.
      layer.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
      layer.style.setProperty("--scale-round-x", "1px");
      layer.style.setProperty("--scale-round-y", "1px");
      const renderer = new lib.TextLayer({ textContentSource: content, container: layer, viewport });
      cancel = () => renderer.cancel();
      await renderer.render();
      if (cancelled) return;
      layer.dataset.renderedPage = String(page);
      setPassagePage({ page, spans: renderer.textDivs, text: content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("") });
    }).catch(e => { if (!cancelled && e.name !== "RenderingCancelledException") setError("This page could not be rendered."); });
    return () => { cancelled = true; cancel?.(); };
  }, [pdf, page, zoom, rotation, width, compact]);

  function selectedPassage() {
    const layer = textLayer.current;
    if (!layer || layer.dataset.renderedPage !== String(page)) return "";
    const selection = layer.ownerDocument.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return "";
    const range = selection.getRangeAt(0);
    if (!layer.contains(range.startContainer) || !layer.contains(range.endContainer)) return "";
    const fragment = range.cloneContents();
    // PDF.js emits a br for an actual end of line; absolute span positions aren't line breaks.
    for (const br of fragment.querySelectorAll("br")) br.replaceWith("\n");
    return fragment.textContent ?? "";
  }
  async function search() {
    const phrase = collapsePdfWhitespace(query).toLocaleLowerCase();
    if (!pdf || !phrase) return;
    findRequest.current?.abort();
    const request = new AbortController();
    findRequest.current = request;
    setSearching(true); setSearchStatus("");
    const start = collapsePdfWhitespace(matchPhrase).toLocaleLowerCase() === phrase ? 1 : 0;
    try {
      for (let offset = start; offset < start + pdf.numPages; offset++) {
        const n = ((page + offset - 1) % pdf.numPages) + 1;
        const p = await pdf.getPage(n);
        const text = (await p.getTextContent()).items.map(i => "str" in i ? i.str : "").join(" ");
        if (request.signal.aborted) return;
        if (collapsePdfWhitespace(text).toLocaleLowerCase().includes(phrase)) { setMatchPhrase(query); setPage(n); setSearchStatus(`Found on page ${n}`); return; }
      }
      setMatchPhrase("");
      setSearchStatus(recognitionAccountId
        ? "No match in the PDF text. You can read text from the image on an individual page."
        : "No match in the PDF text.");
    } catch {
      if (request.signal.aborted) return;
      setSearchStatus("Text search could not read this document. You can still view its pages or download it.");
    } finally { if (findRequest.current === request) setSearching(false); }
  }
  const sourcePage = pdf && page <= 10_000 ? page : null;
  const pageReady = Boolean(pdf && !turningPage && !error && renderedPage === page && requestedPage <= pdf.numPages);
  const canReadImage = mime.startsWith("image/") || (pageReady && sourcePage !== null);
  const scheduleSource = !compact && instructionsAccountId && !error && canReadImage
    ? { accountId: instructionsAccountId, fileId: document.id, page: sourcePage } : undefined;
  // A tap on a disclosure may move focus and collapse a native PDF selection.
  // Leave the range in its own text layer. Actual text fields still receive normal focus.
  function keepPassage(event: PointerEvent<HTMLElement>) {
    if (event.button === 0 && selectedPassage()) event.preventDefault();
  }
  // A thumbnail sits inside a link. Its fallback must leave that link as the single keyboard target.
  if (compact && error) return <span className="flex h-full items-center justify-center px-2 text-center text-xs text-ink-3">Preview unavailable</span>;
  if (compact && mime.startsWith("image/")) {
    const hasThumbnail = document.hasWebCopy || mime.includes("heic") || mime.includes("heif");
    // Authenticated image variants are generated when the original is filed.
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={hasThumbnail ? `${url}?v=thumb` : url} alt="" draggable={false}
      className="h-full w-full object-contain" onError={() => setError("Preview unavailable")} />;
  }
  const preview = <div ref={container} className="flex h-full min-w-0 flex-col rounded-lg border border-line bg-surface">
    {!compact && <div className="space-y-1 border-b border-line p-2">
      <div role="group" aria-label="Reading controls" className="flex flex-wrap items-center gap-1">
        {pdf && <>
          <IconButton size="sm" label="Previous" icon={<ChevronLeft aria-hidden="true" />} disabled={turningPage || page <= 1} onClick={() => setPage(page - 1)} />
          <span className="whitespace-nowrap text-xs" role="status">{turningPage ? "Turning page…" : `Page ${page} / ${pdf.numPages}`}</span>
          <IconButton size="sm" label="Next" icon={<ChevronRight aria-hidden="true" />} disabled={turningPage || page >= pdf.numPages} onClick={() => setPage(page + 1)} />
          <Button size="sm" variant="ghost" className="min-h-11 md:min-h-8" aria-expanded={tools === "find"} aria-controls={`${toolId}-find`} onClick={() => {
            if (tools === "find") setTools(null);
            else { setTools("find"); requestAnimationFrame(() => searchInput.current?.focus()); }
          }}>Find</Button>
        </>}
        <Button size="sm" variant="ghost" className="min-h-11 md:min-h-8" aria-label="View options" aria-expanded={tools === "view"} aria-controls={`${toolId}-view`}
          onPointerDown={keepPassage} onClick={() => setTools(tools === "view" ? null : "view")}>View<span className="hidden sm:inline"> options</span></Button>
        <FullscreenButton />
      </div>
      <div id={`${toolId}-view`} hidden={tools !== "view"} role="group" aria-label="View options" className="flex flex-wrap items-center gap-1">
        <Button size="sm" onClick={() => setZoom(z => Math.max(.25, z - .25))} aria-label="Zoom out">−</Button>
        <Button size="sm" onClick={() => setZoom(z => Math.min(4, z + .25))} aria-label="Zoom in">+</Button>
        <Button size="sm" onClick={() => setZoom(1)}>Fit width</Button>
        <Button size="sm" onClick={() => setRotation(r => (r + 90) % 360)}>Rotate</Button>
        <a className="inline-flex min-h-11 items-center px-2 text-sm text-accent-text underline md:min-h-8" href={`${url}?download=1`} download={document.originalFilename}>Download</a>
      </div>
      {pdf && <form id={`${toolId}-find`} hidden={tools !== "find"} className="flex flex-wrap items-center gap-2"
        onSubmit={e => { e.preventDefault(); void search(); }}>
        <input ref={searchInput} aria-label="Find text in PDF" placeholder="Find in document" className="min-h-9 min-w-0 flex-1 rounded border border-line bg-surface px-2"
          value={query} maxLength={200} onChange={e => { setQuery(e.target.value); setSearchStatus(""); }} />
        <Button size="sm" disabled={turningPage || !query.trim()} loading={searching} type="submit">Find next</Button>
        {searchStatus && <span role="status" className="w-full text-xs">{searchStatus}</span>}
      </form>}
      {(instructionsAccountId || recognitionAccountId) && mime && (pdf ? pageReady && passagePage?.page === page : mime !== "application/pdf" || error) && (
        <SourceTextActions key={JSON.stringify([document.id, sourcePage, instructionsAccountId, recognitionAccountId])}
          file={document} page={sourcePage} scheduleSource={scheduleSource} nativeText={passagePage?.page === page ? passagePage.text : undefined}
          selectedPassage={selectedPassage} keepPassage={keepPassage} fileDrafts={fileDrafts} instructionsAccountId={instructionsAccountId}
          recognitionAccountId={canReadImage ? recognitionAccountId : undefined} />
      )}
    </div>}
    {pdf && initialPage > pdf.numPages && <p role="status" className="p-3 text-sm text-ink-2">The reference points to page {initialPage}. This file has {pdf.numPages} {pdf.numPages === 1 ? "page" : "pages"}. {onPageChange && <Button size="sm" onClick={() => setPage(pdf.numPages)}>Use page {pdf.numPages}</Button>}</p>}
    {error && <p role="alert" className="p-3 text-sm text-overdue">{error} <a href={url} download className="underline">Download original</a></p>}
    <div data-pdf-viewport className={compact ? "pointer-events-none max-h-56 overflow-hidden p-2" : "min-h-0 max-h-[70dvh] flex-1 overflow-auto p-2"}
      onPointerDown={event=>{if(!compact && mime.startsWith("image/") && zoom>1 && event.pointerType==="mouse"){event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);pan.current={x:event.clientX,y:event.clientY,left:event.currentTarget.scrollLeft,top:event.currentTarget.scrollTop};}}}
      onPointerMove={event=>{if(pan.current){event.currentTarget.scrollLeft=pan.current.left-event.clientX+pan.current.x;event.currentTarget.scrollTop=pan.current.top-event.clientY+pan.current.y;}}}
      onPointerUp={()=>{pan.current=null;}} onPointerCancel={()=>{pan.current=null;}}>
      {mime.startsWith("image/") ? <div>{ /* Private images use the authenticated route. */ }
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img onError={()=>setError("This image could not be displayed. Download the original to open it.")} draggable={false} src={document.hasWebCopy || mime.includes("heic") || mime.includes("heif") ? `${url}?v=web` : url} alt={document.caption ?? document.originalFilename ?? "Document"} style={{ width: `${zoom * 100}%`, maxWidth: "none", transform: `rotate(${rotation}deg)` }} /></div> : mime.includes("pdf") ? <div className="relative w-fit"><canvas ref={canvas} aria-label={`PDF page ${page}`} />{!compact && <div key={page} ref={textLayer} className="textLayer" />}
      {!compact && tools === "find" && query === matchPhrase && <PdfSearchMarks page={page} phrase={matchPhrase} spans={passagePage?.page === page ? passagePage.spans : undefined} />}{!pdf && !error && <p role="status">Loading PDF…</p>}</div> : !error && <p className="p-3 text-sm">{mime ? "Preview unavailable for this format." : "Loading document…"}</p>}
    </div>
  </div>;
  return compact ? preview : <FullscreenSurface className="[&[data-fullscreen]]:z-[80]">{preview}</FullscreenSurface>;
}

/** The recognition response and its instruction picker share the exact same source lifetime. */
function SourceTextActions({ file, page, scheduleSource, nativeText, selectedPassage, keepPassage, fileDrafts, instructionsAccountId, recognitionAccountId }: {
  file: PreviewDocument; page: number | null; scheduleSource?: ScheduleExcerptSource; nativeText?: string; selectedPassage: () => string; keepPassage: (event: PointerEvent<HTMLElement>) => void;
  fileDrafts?: FileInstructionDrafts; instructionsAccountId?: string; recognitionAccountId?: string;
}) {
  const recognition = useDocumentRecognition(file.id, page, recognitionAccountId);
  const nameplate = useNameplateReview();
  const control = recognitionAccountId ? { ...recognition, page, nativeText } : undefined;
  const nativePassage = page !== null && nativeText?.trim() ? nativeText : null;
  const recognitionControl = control && <RecognitionControl {...control} scheduleSource={scheduleSource} nameplate={page === null ? nameplate?.pick : undefined} />;
  return <div role="group" aria-label={page === null ? "Use this file" : "Use this page"} className="flex flex-wrap items-center gap-x-2 gap-y-1">
    {scheduleSource && <FileScheduleAction source={scheduleSource} pageText={nativeText} readSelection={page === null ? undefined : selectedPassage} />}
    {instructionsAccountId && <NewProcedureButton accountId={instructionsAccountId} fileDrafts={fileDrafts}
      source={{ id: file.id, name: file.caption || file.originalFilename || "Document", page, pageText: nativeText, selectedPassage }}
      recognition={instructionsAccountId === recognitionAccountId ? control : undefined} />}
    {nativePassage ? <details className="min-w-0 text-sm open:basis-full">
      <summary onPointerDown={keepPassage} className="w-fit cursor-pointer py-2 text-accent-text underline">Page text</summary>
      <div className="space-y-2 py-2">
        <SelectablePassage label={`Text on page ${page}`} text={nativePassage} scheduleSource={scheduleSource} />
        {recognitionControl}
      </div>
    </details> : recognitionControl}
    {scheduleSource && <PageReminders source={scheduleSource} nativeText={nativeText}
      recognizedText={control?.state.status === "ready" ? control.state.text : undefined} />}
    {page === null && nameplate?.editor}
  </div>;
}

/** Use the active URL even if a parked file edit still owns the original server tree. */
export function DocumentGallery({ id }: { id: string }) {
  const params = useSearchParams();
  const galleries = params.getAll("gallery");
  const files = galleries.length === 1 ? galleries[0]!.split(",").slice(0, 100) : [];
  const index = files.indexOf(id);
  if (index < 0 || files.length < 2 || files.some(value => !/^[a-zA-Z0-9_-]{1,64}$/.test(value))) return null;
  const query = new URLSearchParams({ gallery: files.join(",") });
  for (const unit of params.getAll("fromEquipment")) query.append("fromEquipment", unit);
  return <nav aria-label="Document gallery" className="flex flex-wrap gap-3">
    {index > 0 && <Link scroll={false} href={`/documents/${files[index - 1]}?${query}`}>Previous file</Link>}
    <span>{index + 1} / {files.length}</span>
    {index < files.length - 1 && <Link scroll={false} href={`/documents/${files[index + 1]}?${query}`}>Next file</Link>}
  </nav>;
}

export function DocumentLink({ document, children, className, gallery, page, equipmentId }: { document: PreviewDocument; equipmentId?: string; children?: ReactNode; className?: string; gallery?: PreviewDocument[]; page?: number | null }) {
  const ids = gallery && [...new Set(gallery.map(item => item.id))].slice(0, 100);
  const params = new URLSearchParams();
  if (equipmentId) params.set("fromEquipment", equipmentId);
  if (ids && ids.length > 1) params.set("gallery", ids.join(","));
  if (page != null && Number.isSafeInteger(page) && page > 0) params.set("page", String(page));
  const suffix = params.size ? `?${params}` : "";
  return <Link scroll={false} href={(`/documents/${encodeURIComponent(document.id)}${suffix}`) as Route}
    data-equipment-file={equipmentId && !page ? JSON.stringify([equipmentId, document.id]) : undefined}
    className={className ?? "text-left text-sm font-medium text-accent-text underline"}>
    {children ?? document.caption ?? document.originalFilename ?? "View document"}
  </Link>;
}

/** Keep thumbnail renderers and their PDF workers close to the visible scroll area. */
export function DocumentThumbnail({ document, page, list = false }: { document: PreviewDocument; page?: number; list?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  useEffect(() => {
    if (!root.current) return;
    const observer = new IntersectionObserver(
      (entries) => setNearViewport(entries.at(-1)?.isIntersecting ?? false),
      { rootMargin: "100px" },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  return <div ref={root} className={`w-full overflow-hidden rounded border border-line bg-surface-2 ${list ? "h-16 md:h-[4.5rem]" : "h-36"}`} aria-hidden="true">
    {nearViewport && (document.mime === "application/pdf"
      ? <PdfThumbnail key={JSON.stringify([document.id, page])} fileId={document.id} page={page ?? 1} />
      : <DocumentPreview document={document} compact initialPage={page} />)}
  </div>;
}
