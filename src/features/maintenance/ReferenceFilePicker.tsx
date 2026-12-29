"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Input } from "@/ui";
import type { referenceFilePage } from "@/server/queries/documents";

type Results = ReturnType<typeof referenceFilePage>;
type File = Results["files"][number];

export function ReferenceFilePicker({ fileName, onChoose, onRemove, fileLabel = "Saved file", children }: {
  fileName: string | null; onChoose: (file: File) => void; onRemove: () => void;
  fileLabel?: string; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState({ query: "", page: 1 });
  const [reply, setReply] = useState<{ request: typeof request; data: Results | null } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const current = reply?.request === request ? reply : null;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: request.query, page: String(request.page) });
        const response = await fetch(`/api/procedure-reference-files?${params}`, { signal: controller.signal });
        if (!response.ok) throw new Error("File search unavailable");
        const data = await response.json() as Results;
        if (!controller.signal.aborted) setReply({ request, data });
      } catch {
        if (!controller.signal.aborted) setReply({ request, data: null });
      } finally {
        clearTimeout(timeout);
      }
    }, 150);
    const timeout = setTimeout(() => {
      controller.abort();
      setReply({ request, data: null });
    }, 10_000);
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(timeout); };
  }, [open, request]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  return <div className="space-y-2 sm:col-span-6">
    {fileName && <p role="status" className="text-sm [overflow-wrap:anywhere]"><span>{fileLabel}</span> · {fileName}</p>}
    <div className="flex flex-wrap gap-2">
      <Button ref={trigger} size="sm" aria-expanded={open} onClick={() => {
        if (open) close();
        else {
          setRequest({ query: "", page: 1 });
          setOpen(true);
          requestAnimationFrame(() => input.current?.focus());
        }
      }}>{fileName ? "Change saved file" : "Choose a saved file"}</Button>
      {children}
      {fileName && <Button size="sm" variant="ghost" onClick={() => { onRemove(); close(); }}>Remove file link</Button>}
    </div>
    {open && <div className="space-y-2">
      <Input ref={input} type="search" aria-label="Search reference files" placeholder="Search by file or equipment" maxLength={200}
        value={request.query} onInput={event => event.stopPropagation()}
        onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
        onChange={event => { event.stopPropagation(); setRequest({ query: event.target.value, page: 1 }); }} />
      {!current ? <p role="status">Finding files…</p> : !current.data ? <div>
        <p role="alert">Files could not be loaded.</p>
        <Button size="sm" onClick={() => setRequest({ ...request })}>Retry file search</Button>
      </div> : <>
        {!current.data.files.length && <p role="status">No matching saved files.</p>}
        <ul aria-label="Matching reference files" className="max-h-56 overflow-y-auto divide-y divide-line">
          {current.data.files.map(file => <li key={file.id}>
            <button type="button" className="w-full min-h-11 break-words py-2 text-left text-sm text-accent-text hover:underline"
              onClick={() => { onChoose(file); close(); }}>
              <span className="block font-medium">{file.name}</span>
              <span className="text-xs text-ink-2">{[file.filename !== file.name && file.filename, ...file.equipment,
                file.matchPage && `Page ${file.matchPage}`].filter(Boolean).join(" · ")}</span>
            </button>
          </li>)}
        </ul>
        {current.data.lastPage > 1 && <div className="flex items-center gap-2">
          <Button size="sm" disabled={current.data.page <= 1} onClick={() => setRequest({ ...request, page: current.data!.page - 1 })}>Previous files</Button>
          <span>Page {current.data.page} of {current.data.lastPage}</span>
          <Button size="sm" disabled={current.data.page >= current.data.lastPage} onClick={() => setRequest({ ...request, page: current.data!.page + 1 })}>More files</Button>
        </div>}
      </>}
    </div>}
  </div>;
}
