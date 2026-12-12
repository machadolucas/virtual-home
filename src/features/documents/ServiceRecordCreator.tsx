"use client";

import Link from "next/link";
import type { visitPaperwork } from "@/server/queries/documents";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/ui";
import { confirmDiscardEdits } from "@/features/forms/unsaved";
import { ServiceDocumentForm, type ServiceTargets } from "./ServiceDocumentForm";

/** Fetch the household's choices only when someone actually starts a service record. */
export function ServiceRecordCreator({ visitTargets, onFiled, equipmentId, attachmentId, hasServiceRecords, disabled, children }: {
  onFiled?: (id: string, papers: Papers) => void;
  visitTargets?: ServiceTargets; equipmentId?: string; attachmentId?: string; hasServiceRecords?: boolean; disabled?: boolean; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [choices, setChoices] = useState<ServiceTargets | null>(null);
  const [error, setError] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const id = useId();

  useEffect(() => {
    if (!open || visitTargets) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    void (async () => {
      try {
        const reply = await fetch("/api/service-record/targets", { signal, cache: "no-store" });
        if (!reply.ok) throw new Error();
        const data = await reply.json();
        if (!controller.signal.aborted) {
          moveFocus.current = Boolean(container.current?.contains(document.activeElement));
          setChoices(data);
        }
      } catch {
        if (!controller.signal.aborted) setError("Couldn’t load the records you can link. Try again when connected.");
      }
    })();
    return () => controller.abort();
  }, [open, attempt, visitTargets]);

  useEffect(() => {
    if (choices && moveFocus.current) {
      moveFocus.current = false;
      const next = choices.expectedVisit ? 'select[name="kind"]' : equipmentId ? 'textarea[name="notes"]' : 'button[role="combobox"]:not(:disabled)';
      const field = editor.current?.querySelector<HTMLElement>(next) ?? editor.current?.querySelector<HTMLElement>("select");
      field?.focus({ preventScroll: true });
    }
  }, [choices, equipmentId]);

  function close() {
    setOpen(false);
    setChoices(null);
    setError("");
  }

  function cancel() {
    if (!confirmDiscardEdits(editor.current)) return;
    close();
    requestAnimationFrame(() => trigger.current?.focus());
  }

  const addLabel = visitTargets ? "Add invoice or report" : hasServiceRecords ? "Use in another service record" : attachmentId ? "Use in a service record" : "New service record";
  return (
    <div ref={container} className={open ? "w-full space-y-3" : "contents"}>
      {!open && children}
      {!choices && <Button ref={trigger} variant={hasServiceRecords ? "ghost" : "secondary"} disabled={disabled} aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => {
          if (open) return cancel();
          if (visitTargets) {
            moveFocus.current = true;
            setChoices(visitTargets);
          }
          setOpen(true);
        }}>{open ? "Cancel service record" : addLabel}</Button>}
      {open && <div ref={editor} id={id}>
        {choices ? <ServiceDocumentForm targets={choices} attachmentId={attachmentId} defaultEquipmentId={equipmentId} onSaved={(id, papers) => {
          if (papers) onFiled?.(id, papers);
          close();
        }} onCancel={cancel} />
          : error ? <div className="space-y-2"><p role="alert" className="text-sm text-overdue">{error}</p>
            <Button size="sm" onClick={() => { trigger.current?.focus(); setError(""); setAttempt(value => value + 1); }}>Try again</Button></div>
          : <p role="status" className="text-sm text-ink-2">Loading related records…</p>}
      </div>}
    </div>
  );
}

type Papers = ReturnType<typeof visitPaperwork>;

export function VisitFiles({ label, initial, targets }: {
  label: string; initial: Papers; targets: ServiceTargets | null;
}) {
  const [saved, setSaved] = useState<{ source: Papers; papers: Papers; id: string } | null>(null);
  const papers = saved?.source === initial ? saved.papers : initial;
  const filed = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (saved && filed.current?.getClientRects().length) filed.current.focus();
  }, [saved]);

  return (
    <section aria-label={label} className="mt-3 space-y-2 border-t border-line pt-3">
      {papers.length > 0 && <>
        <h3 className="text-sm font-semibold">{label}</h3>
        <ul className="space-y-2 text-sm [overflow-wrap:anywhere]">
          {papers.map(paper => <li key={paper.id}>
            <Link ref={paper.id === saved?.id ? filed : undefined} prefetch={false} href={`/documents/${paper.id}`} className="text-accent-text underline">{paper.name}</Link>
            {paper.info && <span className="line-clamp-2 text-xs text-ink-2">{paper.info}</span>}
          </li>)}
        </ul>
      </>}
      {targets?.expectedVisit && <ServiceRecordCreator visitTargets={targets} onFiled={(id, papers) => setSaved({ source: initial, id, papers })} />}
    </section>
  );
}
