"use client";
/**
 * A title opens a saved draft in the detailed editor. Written steps publish the first version.
 */
import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button, Dialog, Field, Input, Textarea } from "@/ui";
import { createProcedure } from "@/server/actions/maintenance/procedures";
import { readWrittenSteps, type WrittenStep } from "./writtenSteps";
import { messageFor, useAction } from "./useAction";

type FileSource = { id: string; name: string; page: number | null };

export function NewProcedureButton({ source, equipment, accountId }: {
  source?: FileSource;
  equipment?: { id: string; name: string };
  accountId: string;
}) {
  const router = useRouter();
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [lines, setLines] = useState("");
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
  const label = equipment ? "Write instructions" : source ? source.page === null ? "Create instructions from this file" : "Create instructions from this page" : "New procedure";

  async function create() {
    if (pending || written.error || !title.trim()) return;
    const payload = unconfirmed && submitted ? submitted : {
      title: title.trim(), summary: summary.trim() || null,
      writtenSteps: written.steps.length ? written.steps : undefined,
      sourceFile: source ? { id: source.id, page: source.page } : undefined, sourceAssetId: equipment?.id, idempotencyKey: requestKey, expectedAccountId: accountId,
    };
    setConfirming(Boolean(unconfirmed));
    setSubmitted(payload);
    const result = await run(payload);
    if (result !== null) {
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
        onClick={() => { clearFailure(); setOpen(true); }}
      >
        {label}
      </Button>
      <Dialog
        open={open}
        onOpenChange={next => { if (!locked) setOpen(next); }}
        returnFocusRef={trigger}
        size="sm"
        title={label}
        description={equipment ? `For ${equipment.name}` : source ? `${source.name}${source.page ? ` · page ${source.page}` : ""}` : "Save a set of steps or start a draft to finish later."}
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
              {({ id, describedBy, invalid }) => <Textarea id={id} rows={4} value={lines}
                aria-describedby={describedBy} aria-invalid={invalid || undefined}
                onChange={event => setLines(event.target.value)} />}
            </Field>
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
