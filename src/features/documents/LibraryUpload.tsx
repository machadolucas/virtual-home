"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { HOUSE_DOCUMENT_LABELS, type HouseDocumentType } from "@/domain/houseDocuments";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { uploadAsset, type UploadedFile } from "@/features/assets/uploadAsset";
import { FileUp } from "lucide-react";
import { Button } from "@/ui";

type Entry =
  | { status: "waiting" | "retry"; file: File; message?: string }
  | { status: "rejected"; name: string; message: string }
  | { status: "filed"; name: string; document: UploadedFile };
type Category = "all" | "house" | "manuals";
type Batch = { category: Category; accountId: string; drawing?: HouseDocumentType; origin: string; entries: Entry[] };

export function LibraryUpload({ category, accountId, drawing, onBusy }: {
  category: Category; accountId: string; drawing?: HouseDocumentType; onBusy: (busy: boolean) => void;
}) {
  const router = useRouter();
  const [dragging, setDragging] = useState(false);
  const pause = useRef(false);
  const [paused, setPaused] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);

  async function fileBatch(selection: Batch) {
    if (attempt.current || !selection.entries.length) return;
    pause.current = false;
    setPaused(false);
    onBusy(true);
    const controller = new AbortController();
    attempt.current = controller;
    const entries = [...selection.entries];
    setBatch(selection);
    let accountPaused = false;
    try {
      for (const [index, entry] of entries.entries()) {
        if (entry.status !== "waiting" && entry.status !== "retry") continue;
        if (pause.current) break;
        setActive(index);
        const result = await uploadAsset(entry.file, {
          ...(selection.category === "house"
            ? { houseFiling: { accountId: selection.accountId, type: selection.drawing ?? "general" } }
            : { documentAccountId: selection.accountId, kind: selection.category === "manuals" ? "manual" : undefined }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const needsAccount = !result.ok && (result.status === 401 || result.status === 403);
        if (result.ok) {
          entries[index] = { status: "filed", name: entry.file.name, document: result.file };
        } else if (needsAccount || result.unconfirmed || result.status === 429) {
          entries[index] = { status: "retry", file: entry.file, message: needsAccount
            ? "Sign back into the account that selected these documents, then retry."
            : result.unconfirmed ? "Upload not confirmed." : "Too many uploads. Try again shortly." };
        } else {
          entries[index] = { status: "rejected", name: entry.file.name, message: result.message };
        }
        setBatch({ ...selection, entries: [...entries] });
        if (needsAccount || (!result.ok && result.status === 429)) {
          accountPaused = needsAccount;
          break;
        }
      }
    } finally {
      attempt.current = null;
      if (!controller.signal.aborted) {
        setActive(null);
        onBusy(entries.some(entry => entry.status === "waiting" || entry.status === "retry"));
        const only = entries.length === 1 ? entries[0] : undefined;
        const current = new URL(window.location.href);
        const atOrigin = current.pathname + current.search === selection.origin &&
          (current.searchParams.get("drawing") ?? undefined) === selection.drawing;
        if (atOrigin && only?.status === "filed" && (!selection.drawing || selection.drawing === only.document.houseDocumentType)) {
          setBatch(null);
          router.push(`/documents/${only.document.id}`);
        }
        if (!accountPaused && current.pathname === "/documents" && entries.some(entry => entry.status === "filed")) router.refresh();
      }
    }
  }

  const remaining = batch?.entries.some(entry => entry.status === "waiting" || entry.status === "retry");
  const manual = category === "manuals";
  const label = manual ? "Upload manual" : category === "all" ? "Upload document"
    : !drawing ? "Upload house documents" : drawing === "general" ? "Upload general house documents"
    : `Upload ${HOUSE_DOCUMENT_LABELS[drawing].toLowerCase()}s`;
  const count = batch?.entries.filter(entry => entry.status === "filed").length ?? 0;
  const disabled = active !== null || Boolean(remaining);
  const inputLabel = manual ? "Choose manual" : category === "house" ? "Choose house document" : "Choose document";
  const uploadLabel = manual ? "Manual uploads" : category === "house" ? "House document uploads" : "Document uploads";
  const select = (files: File[]) => fileBatch({
    category, accountId, drawing, origin: window.location.pathname + window.location.search,
    entries: files.map(file => ({ status: "waiting", file })),
  });
  return <>
    <div role="group" aria-label={manual ? "Add manuals" : category === "house" ? "Add house documents" : "Add documents"}
      className={`inline-flex flex-wrap items-center gap-2 rounded-lg md:border md:border-dashed md:p-1.5 ${dragging ? "border-accent bg-accent-soft" : "border-line"}`}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? "none" : "copy";
        setDragging(!disabled);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        if (!disabled) void select(Array.from(event.dataTransfer.files));
      }}>
      <AssetUploader accept="application/pdf,image/*" label={label} inputLabel={inputLabel}
        disabled={disabled} onFilesSelected={select} icon={<FileUp />} />
      <span className="hidden pr-2 text-xs text-ink-2 md:inline">or drop PDFs and images here</span>
      <span className="text-xs text-ink-3 md:hidden">Choose one or more files</span>
    </div>
    {batch && <section aria-label={uploadLabel} className="w-full space-y-2 rounded-lg border border-line p-3 text-sm">
      <p role="status">{count} of {batch.entries.length} {batch.entries.length === 1 ? "file" : "files"} filed{active !== null ? ` · Uploading file ${active + 1}` : ""}</p>
      {remaining && <p className="text-xs text-ink-2">Keep this tab on the same document category until the remaining files finish.</p>}
      {active !== null && batch.entries.some((entry, i) => i > active && entry.status === "waiting") &&
        <Button size="sm" variant="ghost" disabled={paused} onClick={() => { pause.current = true; setPaused(true); }}>
          {paused ? "Pausing after this file…" : "Pause after this file"}
        </Button>}
      <ul className="max-h-64 space-y-1 overflow-y-auto">
        {batch.entries.map((entry, index) => {
          if (entry.status === "filed") return <li key={index} className="break-words">
            <Link href={`/documents/${entry.document.id}`} scroll={false} className="inline-flex min-h-11 items-center text-accent-text underline md:min-h-8">
              {entry.document.title}
            </Link>
            {entry.document.deduped && <span className="ms-2 text-xs text-ink-2">Existing file reused</span>}
            {batch.category === "house" && entry.document.houseDocumentType && entry.document.houseDocumentType !== (batch.drawing ?? "general") &&
              <span className="ms-2 text-ink-2">Already filed as {HOUSE_DOCUMENT_LABELS[entry.document.houseDocumentType]}</span>}
            {entry.name !== entry.document.title && <span className="ms-2 text-ink-3">Selected as {entry.name}</span>}
          </li>;
          return <li key={index} className="break-words">
            <span className="font-medium">{"file" in entry ? entry.file.name : entry.name}</span>
            {" · "}{active === index ? "Uploading…" : entry.message ?? "Waiting"}
          </li>;
        })}
      </ul>
      {active === null && <div className="flex flex-wrap gap-2">
        {remaining && <Button onClick={() => void fileBatch(batch)}>{paused ? "Resume uploads" : "Retry remaining files"}</Button>}
        <Button variant="ghost" onClick={() => { setBatch(null); onBusy(false); }}>{remaining ? "Discard remaining files" : "Dismiss results"}</Button>
      </div>}
    </section>}
  </>;
}
