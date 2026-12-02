"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { uploadAsset, type UploadedFile } from "@/features/assets/uploadAsset";
import { Button } from "@/ui";

type Entry =
  | { status: "waiting" | "retry"; file: File; message?: string }
  | { status: "rejected"; name: string; message: string }
  | { status: "filed"; name: string; document: UploadedFile };
type Batch = { accountId: string; entries: Entry[] };

export function HouseDocumentUpload({ accountId }: { accountId: string }) {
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
        const result = await uploadAsset(entry.file, { houseAccountId: selection.accountId, signal: controller.signal });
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
        setBatch({ accountId: selection.accountId, entries: [...entries] });
        if (needsAccount) {
          accountPaused = true;
          break;
        }
      }
    } finally {
      attempt.current = null;
      if (!controller.signal.aborted) {
        setActive(null);
        if (!accountPaused && entries.some(entry => entry.status === "filed")) router.refresh();
      }
    }
  }

  const remaining = batch?.entries.some(entry => entry.status === "waiting" || entry.status === "retry");
  const count = batch?.entries.filter(entry => entry.status === "filed").length ?? 0;
  return <>
    <AssetUploader accept="application/pdf,image/*" label="Upload house documents" inputLabel="Choose house document"
      houseAccountId={accountId} disabled={active !== null || remaining}
      onMultipleFiles={files => fileBatch({ accountId, entries: files.map(file => ({ status: "waiting", file })) })}
      onUploaded={file => {
        setBatch(null);
        router.push(`/documents/${file.id}`);
        router.refresh();
      }} />
    {batch && <section aria-label="House document uploads" className="w-full space-y-2 rounded-lg border border-line p-3 text-sm">
      <p role="status">{count} of {batch.entries.length} files filed{active !== null ? ` · Uploading file ${active + 1}` : ""}</p>
      <ul className="space-y-1">
        {batch.entries.map((entry, index) => {
          if (entry.status === "filed") return <li key={index} className="break-words">
            <Link href={`/documents/${entry.document.id}`} scroll={false} className="inline-flex min-h-11 items-center text-accent-text underline md:min-h-8">
              {entry.document.title}
            </Link>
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
