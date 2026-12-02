"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { HOUSE_DOCUMENT_LABELS, type HouseDocumentType } from "@/domain/houseDocuments";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { uploadAsset, type UploadedFile } from "@/features/assets/uploadAsset";
import { Button } from "@/ui";

type Entry =
  | { status: "waiting" | "retry"; file: File; message?: string }
  | { status: "rejected"; name: string; message: string }
  | { status: "filed"; name: string; document: UploadedFile };
type Batch = { accountId: string; drawing?: HouseDocumentType; origin: string; entries: Entry[] };

export function HouseDocumentUpload({ accountId, drawing }: { accountId: string; drawing?: HouseDocumentType }) {
  const router = useRouter();
  const attempt = useRef<AbortController | null>(null);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);

  async function fileBatch(selection: Batch) {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    const entries = [...selection.entries];
    setBatch(selection);
    let accountPaused = false;
    try {
      for (const [index, entry] of entries.entries()) {
        if (entry.status !== "waiting" && entry.status !== "retry") continue;
        setActive(index);
        const result = await uploadAsset(entry.file, {
          houseFiling: { accountId: selection.accountId, type: selection.drawing ?? "general" }, signal: controller.signal,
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
        if (needsAccount) {
          accountPaused = true;
          break;
        }
      }
    } finally {
      attempt.current = null;
      if (!controller.signal.aborted) {
        setActive(null);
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
  const label = !drawing ? "Upload house documents" : drawing === "general" ? "Upload general house documents"
    : `Upload ${HOUSE_DOCUMENT_LABELS[drawing].toLowerCase()}s`;
  const count = batch?.entries.filter(entry => entry.status === "filed").length ?? 0;
  return <>
    <AssetUploader accept="application/pdf,image/*" label={label} inputLabel="Choose house document"
      disabled={active !== null || remaining}
      onFilesSelected={files => fileBatch({
        accountId, drawing, origin: window.location.pathname + window.location.search,
        entries: files.map(file => ({ status: "waiting", file })),
      })} />
    {batch && <section aria-label="House document uploads" className="w-full space-y-2 rounded-lg border border-line p-3 text-sm">
      <p role="status">{count} of {batch.entries.length} {batch.entries.length === 1 ? "file" : "files"} filed{active !== null ? ` · Uploading file ${active + 1}` : ""}</p>
      <ul className="space-y-1">
        {batch.entries.map((entry, index) => {
          if (entry.status === "filed") return <li key={index} className="break-words">
            <Link href={`/documents/${entry.document.id}`} scroll={false} className="inline-flex min-h-11 items-center text-accent-text underline md:min-h-8">
              {entry.document.title}
            </Link>
            {entry.document.houseDocumentType && entry.document.houseDocumentType !== (batch.drawing ?? "general") &&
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
        {remaining && <Button onClick={() => void fileBatch(batch)}>Retry remaining files</Button>}
        <Button variant="ghost" onClick={() => setBatch(null)}>{remaining ? "Discard remaining files" : "Dismiss results"}</Button>
      </div>}
    </section>}
  </>;
}
