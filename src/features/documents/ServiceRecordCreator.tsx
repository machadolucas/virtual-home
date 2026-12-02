"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/ui";
import { confirmDiscardEdits } from "@/features/forms/unsaved";
import type { DocumentTargets } from "./LibraryControls";
import { ServiceDocumentForm } from "./ServiceDocumentForm";

/** Fetch the household's choices only when someone actually starts a service record. */
export function ServiceRecordCreator({ equipmentId, attachmentId, hasServiceRecords, disabled, children }: {
  equipmentId?: string; attachmentId?: string; hasServiceRecords?: boolean; disabled?: boolean; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [choices, setChoices] = useState<Omit<DocumentTargets, "projects"> | null>(null);
  const [error, setError] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const id = useId();

  useEffect(() => {
    if (!open) return;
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
  }, [open, attempt]);

  useEffect(() => {
    if (choices && moveFocus.current) {
      moveFocus.current = false;
      const next = equipmentId ? 'textarea[name="notes"]' : 'button[role="combobox"]:not(:disabled)';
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

  const addLabel = hasServiceRecords ? "Use in another service record" : attachmentId ? "Use in a service record" : "New service record";
  return (
    <div ref={container} className={open ? "w-full space-y-3" : "contents"}>
      {!open && children}
      {!choices && <Button ref={trigger} variant={hasServiceRecords ? "ghost" : "secondary"} disabled={disabled} aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => open ? cancel() : setOpen(true)}>{open ? "Cancel service record" : addLabel}</Button>}
      {open && <div ref={editor} id={id}>
        {choices ? <ServiceDocumentForm targets={choices} attachmentId={attachmentId} defaultEquipmentId={equipmentId} onSaved={close} onCancel={cancel} />
          : error ? <div className="space-y-2"><p role="alert" className="text-sm text-overdue">{error}</p>
            <Button size="sm" onClick={() => { trigger.current?.focus(); setError(""); setAttempt(value => value + 1); }}>Try again</Button></div>
          : <p role="status" className="text-sm text-ink-2">Loading related records…</p>}
      </div>}
    </div>
  );
}
