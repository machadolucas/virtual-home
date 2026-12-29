"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input } from "@/ui";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useAction } from "@/features/settings/actionClient";
import { fileEquipmentDocument } from "@/server/actions/documents";
import { EquipmentFileType } from "./EquipmentFileType";
import type { AssetDocumentRole } from "./labels";

type SavedFile = {
  id: string; name: string; filename: string; format: string; manual: boolean;
  equipment?: string; others: number;
};
type Options = { files: SavedFile[]; page: number; lastPage: number; accountId: string };
const accountChanged = "Sign back into the account that selected this file to confirm the link.";

export function LinkSavedFile({ assetId, open, onOpenChange }: {
  assetId: string; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const disclosure = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [request, setRequest] = useState({ query: "", page: 1 });
  const [reply, setReply] = useState<{ request: typeof request; data: Options | null } | null>(null);
  const [choice, setChoice] = useState<{ file: SavedFile; accountId: string } | null>(null);
  const [role, setRole] = useState<AssetDocumentRole>("document");
  const save = useAction(fileEquipmentDocument, {
    successTitle: "File linked to equipment", showErrorToast: false,
    messages: {
      filing_account_changed: accountChanged,
      file_already_on_equipment: "This file is already linked to this equipment. Open its document record to change the file type.",
      document_not_found: "This file is no longer available. Choose another file.",
      unsupported_equipment_file: "Choose a PDF or image.",
    },
    onSuccess: () => {
      setChoice(null);
      setRequest({ query: "", page: 1 });
      if (disclosure.current) disclosure.current.open = false;
      if (trigger.current?.getClientRects().length) trigger.current.focus({ preventScroll: true });
      router.refresh();
    },
  });
  const locked = save.pending || save.unconfirmed || save.error === accountChanged;
  const current = reply?.request === request ? reply : null;

  useEffect(() => {
    if (!open || choice) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setReply({ request, data: null });
    }, 10000);
    const debounce = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ equipment: assetId, q: request.query, page: String(request.page) });
        const res = await fetch(`/api/equipment-file-candidates?${params}`, { signal: controller.signal });
        if (!res.ok) throw new Error("File search unavailable");
        const data = await res.json() as Options;
        if (!controller.signal.aborted) setReply({ request, data });
      } catch {
        if (!controller.signal.aborted) setReply({ request, data: null });
      } finally {
        clearTimeout(timeout);
      }
    }, 150);
    return () => { controller.abort(); clearTimeout(debounce); clearTimeout(timeout); };
  }, [assetId, open, choice, request]);

  return (
    <details ref={disclosure} onToggle={event => onOpenChange(event.currentTarget.open)} className="rounded border border-line p-3">
      <summary ref={trigger} className="cursor-pointer text-sm font-medium">Link an existing file</summary>
      {!choice && <div className="mt-3 space-y-2">
        <Input ref={search} type="search" aria-label="Search saved files" placeholder="File, equipment, room or model" maxLength={200}
          value={request.query} onChange={event => setRequest({ query: event.target.value, page: 1 })} />
        {!current ? <p role="status" className="text-sm text-ink-3">Loading files…</p> : !current.data ? <>
          <p role="alert" className="text-sm text-overdue">Saved files could not be loaded.</p>
          <Button size="sm" onClick={() => setRequest({ ...request })}>Retry file search</Button>
        </> : current.data.files.length === 0 ? (
          <p role="status" className="text-sm text-ink-2">{request.query.trim() ? "No matching files to link." : "No other saved PDFs or images to link."}</p>
        ) : <>
          <ul aria-label="Matching saved files" className="max-h-56 overflow-y-auto divide-y divide-line">
            {current.data.files.map(file => <li key={file.id}>
              <button type="button" className="flex min-h-11 w-full flex-wrap items-baseline gap-x-2 py-2 text-left text-sm text-accent-text hover:underline"
                onClick={() => {
                  setChoice({ file, accountId: current.data!.accountId });
                  setRole(file.manual ? "manual" : "document");
                  if (form.current) markEditorDirty(form.current);
                  requestAnimationFrame(() => form.current?.querySelector<HTMLButtonElement>('[role="combobox"]')?.focus());
                }}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{file.name}</span>
                <span className="min-w-0 text-xs text-ink-3 [overflow-wrap:anywhere]">
                  {[file.name !== file.filename && file.filename, file.manual ? "Manual" : file.format].filter(Boolean).join(" · ")}
                </span>
                {file.equipment && <span className="w-full text-xs text-ink-2 [overflow-wrap:anywhere]">
                  Linked to {file.equipment}{file.others > 0 ? ` + ${file.others} more` : ""}
                </span>}
              </button>
            </li>)}
          </ul>
          {current.data.lastPage > 1 && <div className="flex items-center gap-2">
            {current.data.page > 1 && <Button size="sm" onClick={() => setRequest({ ...request, page: current.data!.page - 1 })}>Previous files</Button>}
            {current.data.page < current.data.lastPage && <Button size="sm" onClick={() => setRequest({ ...request, page: current.data!.page + 1 })}>More files</Button>}
          </div>}
        </>}
      </div>}
      <form ref={form} data-unsaved hidden={!choice} aria-label="File this attachment" onSubmit={event => {
        event.preventDefault();
        if (choice && !save.pending) save.run({ attachmentId: choice.file.id, assetId, role, expectedAccountId: choice.accountId });
      }}>
        {choice && <div className="mt-3 flex flex-wrap items-end gap-3">
          <p className="w-full text-sm font-medium [overflow-wrap:anywhere]">{choice.file.name}</p>
          <EquipmentFileType label="File type for this link" value={role} onChange={setRole} disabled={locked} />
          <Button type="submit" variant="primary" loading={save.pending}>{save.unconfirmed || save.error === accountChanged ? "Confirm file link" : "Link file"}</Button>
          <Button size="sm" variant="ghost" disabled={save.pending} onClick={() => {
            if (form.current) clearEditorDirty(form.current);
            setChoice(null);
            setRequest({ ...request });
            save.reset();
            requestAnimationFrame(() => search.current?.focus());
          }}>Choose another file</Button>
          {save.error && <p role="alert" className="w-full text-sm text-overdue">{save.error}</p>}
        </div>}
      </form>
    </details>
  );
}
