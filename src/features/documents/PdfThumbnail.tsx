"use client";

import { useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";

// A dense document list can expose many PDFs at once. Keep only the rendered
// pixels of a visible page, never a worker and a parsed document per row.
const waiting = new Set<() => Promise<void>>();
let running = 0;
function fillSlots() {
  for (const job of waiting) {
    if (running >= 2) return;
    waiting.delete(job);
    running++;
    void job().finally(() => { running--; fillSlots(); });
  }
}

export function PdfThumbnail({ fileId, page }: { fileId: string; page: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    let destroy: (() => Promise<void>) | undefined;
    async function render() {
      try {
        const lib = await import("pdfjs-dist");
        if (cancelled || !canvas.current) return;
        const target = canvas.current;
        lib.GlobalWorkerOptions.workerSrc = "/api/pdf-worker";
        const task = lib.getDocument({
          url: `/api/attachments/${encodeURIComponent(fileId)}`,
          disableAutoFetch: true, disableStream: true,
        });
        destroy = () => task.destroy().catch(() => undefined);
        const pdf = await task.promise;
        if (cancelled) return;
        const sheet = await pdf.getPage(page);
        if (cancelled) return;
        const base = sheet.getViewport({ scale: 1 });
        // The largest existing preview card is 160 by 144 CSS pixels.
        const viewport = sheet.getViewport({ scale: Math.min(320 / base.width, 288 / base.height) });
        target.width = Math.ceil(viewport.width);
        target.height = Math.ceil(viewport.height);
        await sheet.render({ canvas: target, viewport }).promise;
        if (!cancelled) setReady(true);
      } catch {
        // A locked or unavailable preview must not block opening the original.
      }
    }
    function cancel() {
      cancelled = true;
      waiting.delete(job);
      stop();
    }
    async function job() {
      // PDF.js can leave its load promise pending when a scrolled-away row
      // is destroyed during a fetch. Release the slot on actual teardown.
      const timeout = window.setTimeout(cancel, 15_000);
      try {
        await Promise.race([render(), stopped]);
      } finally {
        window.clearTimeout(timeout);
        await destroy?.();
      }
    }
    waiting.add(job);
    fillSlots();
    return cancel;
  }, [fileId, page]);

  return <div className="relative grid h-full w-full place-items-center">
    {!ready && <FileText className="absolute size-5 text-ink-3" aria-hidden="true" />}
    <canvas ref={canvas} aria-label={`PDF page ${page}`} className={`absolute inset-0 h-full w-full object-contain ${ready ? "" : "invisible"}`} />
  </div>;
}
