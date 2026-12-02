"use client";
/**
 * A title opens a saved draft in the detailed editor. Written steps publish the first version.
 */
import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button, Dialog, Field, Input, Textarea } from "@/ui";
import { createProcedure } from "@/server/actions/maintenance/procedures";
import { readWrittenSteps, type WrittenStep } from "./writtenSteps";
import { messageFor, useAction } from "./useAction";

type FileSource = { id: string; name: string; page: number | null; pageText?: string };
export type FileInstructionDrafts = Map<string, { title: string; lines: string }>;
function draftKey(accountId: string, file: FileSource) {
  return JSON.stringify([accountId, file.id, file.page]);
}
function fileActionLabel(file: FileSource) {
  return file.page === null ? "Create instructions from this file" : "Create instructions from this page";
}

export function NewProcedureButton({ source, fileDrafts, equipment, accountId }: {
  source?: FileSource & { selectedPassage?: () => string };
  fileDrafts?: FileInstructionDrafts;
  equipment?: { id: string; name: string };
  accountId: string;
}) {
  const router = useRouter();
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [lines, setLines] = useState("");
  const [openedFile, setOpenedFile] = useState<FileSource>();
  const [highlight, setHighlight] = useState("");
  const pointerSelection = useRef<{ key: string; text: string } | null>(null);
  const stepsInput = useRef<HTMLTextAreaElement>(null);
  const written = readWrittenSteps(lines);
  const trigger = useRef<HTMLButtonElement>(null);
  const { run, pending, failure, requestKey, clearFailure } = useAction(createProcedure, { refresh: false, inlineErrors: true });
  const [submitted, setSubmitted] = useState<{
    title: string; summary: string | null; writtenSteps?: WrittenStep[]; sourceFile?: { id: string; page: number | null }; sourceAssetId?: string; idempotencyKey: string; expectedAccountId: string;
  } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const unconfirmed = failure?.error === "connection_lost" || failure?.error === "internal" ||
    (confirming && (failure?.error === "procedure_account_changed" || failure?.error === "unauthorized"));
  const locked = pending || Boolean(unconfirmed);
  const label = equipment ? "Write instructions" : source ? fileActionLabel(source) : "New procedure";
  const scope = openedFile && draftKey(accountId, openedFile);
  const pageText = openedFile && source?.id === openedFile.id && source.page === openedFile.page
    ? source.pageText : openedFile?.pageText;

  useEffect(() => {
    if (!open || !scope || !fileDrafts) return;
    if (title || lines) fileDrafts.set(scope, { title, lines });
    else fileDrafts.delete(scope);
  }, [open, scope, fileDrafts, title, lines]);

  function openForm(pointer: boolean) {
    if (source) {
      const key = draftKey(accountId, source);
      const clicked = pointer ? pointerSelection.current : null;
      const selected = source.page === null ? "" : clicked?.key === key ? clicked.text : source.selectedPassage?.() ?? "";
      const passage = selected.trim() ? selected : "";
      const draft = fileDrafts?.get(key);
      setOpenedFile({ id: source.id, name: source.name, page: source.page, pageText: source.pageText });
      setTitle(draft?.title ?? "");
      setLines(draft?.lines ?? passage);
      setHighlight(draft && passage ? passage : "");
    }
    pointerSelection.current = null;
    clearFailure();
    setOpen(true);
  }

  function appendPassage(passage: string) {
    if (!passage.trim()) return;
    setLines(current => current + (current && !/[\r\n]$/.test(current) ? "\n" : "") + passage);
    stepsInput.current?.focus();
  }

  async function create() {
    if (pending || written.error || !title.trim()) return;
    const payload = unconfirmed && submitted ? submitted : {
      title: title.trim(), summary: summary.trim() || null,
      writtenSteps: written.steps.length ? written.steps : undefined,
      sourceFile: openedFile ? { id: openedFile.id, page: openedFile.page } : undefined, sourceAssetId: equipment?.id, idempotencyKey: requestKey, expectedAccountId: accountId,
    };
    setConfirming(Boolean(unconfirmed));
    setSubmitted(payload);
    const result = await run(payload);
    if (result !== null) {
      if (scope) fileDrafts?.delete(scope);
      setOpen(false);
      setTitle("");
      setSummary("");
      setLines("");
      setSubmitted(null);
      setConfirming(false);
      router.push(`/procedures/${result.procedureId}`);
    }
  }

  return (
    <>
      <Button
        ref={trigger}
        variant={source || equipment ? "secondary" : "primary"}
        size="sm"
        icon={<Plus aria-hidden="true" />}
        onPointerDown={event => {
          // A toolbar click moves focus and can collapse the native PDF selection.
          pointerSelection.current = event.button === 0 && source?.selectedPassage
            ? { key: draftKey(accountId, source), text: source.selectedPassage() } : null;
        }}
        onPointerCancel={() => { pointerSelection.current = null; }}
        onClick={event => openForm(event.detail > 0)}
      >
        {label}
      </Button>
      <Dialog
        open={open}
        onOpenChange={next => { if (!locked) setOpen(next); }}
        returnFocusRef={trigger}
        size="sm"
        title={openedFile ? fileActionLabel(openedFile) : label}
        description={equipment ? `For ${equipment.name}` : openedFile ? `${openedFile.name}${openedFile.page ? ` · page ${openedFile.page}` : ""}` : "Save a set of steps or start a draft to finish later."}
        footer={
          <>
            <Button variant="ghost" disabled={locked} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={!title.trim() || Boolean(written.error)}
              type="submit" form={formId}
            >
              {unconfirmed ? "Confirm previous creation" : written.steps.length ? "Save instructions" : "Save draft"}
            </Button>
          </>
        }
      >
        <form id={formId} onSubmit={event => {
          event.preventDefault();
          event.stopPropagation();
          void create();
        }}>
          <fieldset disabled={locked} className="flex flex-col gap-3">
            <Field label="Title" required>
              {({ id }) => (
                <Input
                  id={id}
                  value={title}
                  maxLength={200}
                  placeholder="Replace the ventilation filters"
                  onChange={(event) => setTitle(event.target.value)}
                />
              )}
            </Field>
            <Field label="Steps" help="Write or paste one step per line. Leave empty to continue in the detailed editor." error={written.error ?? undefined}>
              {({ id, describedBy, invalid }) => <Textarea ref={stepsInput} id={id} rows={4} value={lines}
                aria-describedby={describedBy} aria-invalid={invalid || undefined}
                onChange={event => setLines(event.target.value)} />}
            </Field>
            {highlight && <Button size="sm" onClick={() => { appendPassage(highlight); setHighlight(""); }}>
              Add highlighted PDF text to steps
            </Button>}
            {openedFile?.page && pageText?.trim() ? <PagePassagePicker page={openedFile.page}
              text={pageText} onAdd={appendPassage} /> : null}
            {!source && !equipment && <Field label="Summary" help="One line, shown when picking a procedure for a plan.">
              {({ id }) => (
                <Input
                  id={id}
                  value={summary}
                  onChange={(event) => setSummary(event.target.value)}
                />
              )}
            </Field>}
            {failure !== null ? (
              <p role="alert" className="text-sm text-overdue">{failure.error === "procedure_account_changed" || failure.error === "unauthorized"
                ? "Sign back into the account that started these instructions to continue."
                : unconfirmed ? "The reply did not confirm whether the procedure was created. Confirm the previous creation to reopen it." : messageFor(failure)}</p>
            ) : null}
          </fieldset>
        </form>
      </Dialog>
    </>
  );
}

function PagePassagePicker({ page, text, onAdd }: { page: number; text: string; onAdd: (value: string) => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [hasSelection, setHasSelection] = useState(false);
  function selected() {
    const field = input.current;
    return field ? field.value.slice(field.selectionStart, field.selectionEnd) : "";
  }
  return (
    <details>
      <summary className="cursor-pointer py-2 text-sm font-medium text-accent-text">Choose text from page {page}</summary>
      <Field label={`Text on page ${page}`} help="Select the passage you want. You can use Shift and the arrow keys to select text.">
        {({ id, describedBy }) => <Textarea ref={input} id={id} aria-describedby={describedBy} rows={5}
          value={text} readOnly onSelect={() => setHasSelection(Boolean(selected().trim()))} />}
      </Field>
      <Button size="sm" className="mt-2" disabled={!hasSelection} onClick={() => {
        onAdd(selected());
        const field = input.current;
        if (field) field.setSelectionRange(field.selectionEnd, field.selectionEnd);
        setHasSelection(false);
      }}>Add selected text to steps</Button>
    </details>
  );
}
