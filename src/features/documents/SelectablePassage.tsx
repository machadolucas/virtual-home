"use client";

import { useRef, useState } from "react";
import { Button, Field, Textarea } from "@/ui";
import type { ScheduleExcerptSource } from "@/features/maintenance/ScheduleExcerpt";
import { FileScheduleAction } from "./FileScheduleAction";
import type { NameplatePick } from "./NameplateContext";

export function SelectablePassage({ label, text, onAdd, canJoinLines = false, nameplate, scheduleSource }: {
  label: string; text: string; onAdd?: (passage: string) => void; canJoinLines?: boolean; nameplate?: NameplatePick; scheduleSource?: ScheduleExcerptSource;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [picked, setPicked] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const shortPassage = text.length <= 48 && text.split(/\r\n|\r|\n/).length <= 2;
  const hasSelection = Boolean(picked.trim());
  const multiline = canJoinLines && /[\r\n]/.test(picked.trim());
  const identifier = picked.trim();
  const canUse = !nameplate?.locked && identifier.length > 0 && identifier.length <= 500 && !/[\r\n]/.test(identifier);
  function add(join: boolean) {
    const field = input.current;
    if (!field || !onAdd) return;
    const passage = field.value.slice(field.selectionStart, field.selectionEnd);
    if (!passage.trim()) return;
    // OCR reports visual lines. Only the reader can tell whether they form a single step.
    onAdd(join ? passage.split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean).join(" ") : passage);
    field.setSelectionRange(field.selectionEnd, field.selectionEnd);
    setPicked("");
  }
  async function copy() {
    const field = input.current;
    if (!field) return;
    const selected = field.selectionStart !== field.selectionEnd;
    const start = selected ? field.selectionStart : 0;
    const end = selected ? field.selectionEnd : text.length;
    try {
      await navigator.clipboard.writeText(text.slice(start, end));
      if (input.current === field) setCopyStatus("Copied.");
    } catch {
      // Permission UI can collapse the original selection or outlive this file/page.
      if (input.current !== field || field.closest("[inert]")) return;
      field.focus();
      field.setSelectionRange(start, end);
      setCopyStatus("Use your device’s Copy command for the selected text.");
    }
  }
  return <div>
    <Field label={label} help={<>
      <span className="pointer-coarse:hidden">Drag to select text, or use Shift and the arrow keys.</span>
      <span className="hidden pointer-coarse:inline">Touch and hold a word, then drag the handles to select text.</span>
    </>}>
      {({ id, describedBy }) => <Textarea ref={input} id={id} aria-describedby={describedBy}
        rows={shortPassage ? 2 : 5} className={shortPassage ? "!min-h-0" : undefined}
        readOnly value={text} onSelect={event => {
          const field = event.currentTarget;
          setPicked(field.value.slice(field.selectionStart, field.selectionEnd));
        }} />}
    </Field>
    {onAdd ? <div className="mt-2 flex flex-wrap gap-2">
      {multiline && <Button size="sm" onClick={() => add(true)}>Add as one step</Button>}
      <Button size="sm" disabled={!hasSelection} onClick={() => add(false)}>
        {multiline ? "Add one step per line" : "Add selected text to steps"}
      </Button>
    </div> : <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button size="sm" onClick={copy}>{hasSelection ? "Copy selected text" : "Copy text"}</Button>
      {nameplate && <>
        <Button size="sm" disabled={!canUse} onClick={() => nameplate.stage("modelName", identifier)}>Use as model</Button>
        <Button size="sm" disabled={!canUse} onClick={() => nameplate.stage("serialNumber", identifier)}>Use as serial number</Button>
        {hasSelection && !nameplate.locked && !canUse && <span className="text-sm">Select a single identifier of up to 500 characters.</span>}
      </>}
      {scheduleSource && <FileScheduleAction source={scheduleSource} pageText={text} passage={picked} />}
      <span role="status" className="text-sm">{copyStatus}</span>
    </div>}
  </div>;
}
