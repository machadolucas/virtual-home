"use client";
/**
 * Creating a procedure: title, one line of summary, and nothing else — the rest is written in the
 * editor, which is where the work actually is.
 */
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button, Dialog, Field, Input } from "@/ui";
import { createProcedure } from "@/server/actions/maintenance/procedures";
import { messageFor, useAction } from "./useAction";

type FileSource = { id: string; name: string; page: number | null };

export function NewProcedureButton({ source, accountId }: { source?: FileSource; accountId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const { run, pending, failure, requestKey, clearFailure } = useAction(createProcedure, { refresh: false, inlineErrors: true });
  const [submitted, setSubmitted] = useState<{
    title: string; summary: string | null; sourceFile?: { id: string; page: number | null }; idempotencyKey: string; expectedAccountId: string;
  } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const unconfirmed = failure?.error === "connection_lost" || failure?.error === "internal" ||
    (confirming && (failure?.error === "procedure_account_changed" || failure?.error === "unauthorized"));
  const locked = pending || Boolean(unconfirmed);
  const label = source ? source.page === null ? "Create instructions from this file" : "Create instructions from this page" : "New procedure";

  async function create() {
    if (pending) return;
    const payload = unconfirmed && submitted ? submitted : {
      title: title.trim(), summary: summary.trim() || null,
      sourceFile: source ? { id: source.id, page: source.page } : undefined, idempotencyKey: requestKey, expectedAccountId: accountId,
    };
    setConfirming(Boolean(unconfirmed));
    setSubmitted(payload);
    const result = await run(payload);
    if (result !== null) {
      setOpen(false);
      setTitle("");
      setSummary("");
      setSubmitted(null);
      setConfirming(false);
      router.push(`/procedures/${result.procedureId}`);
    }
  }

  return (
    <>
      <Button
        ref={trigger}
        variant={source ? "secondary" : "primary"}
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
        description={source ? `${source.name}${source.page ? ` · page ${source.page}` : ""}` : "Add the steps and details, then save the procedure."}
        footer={
          <>
            <Button variant="ghost" disabled={locked} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={title.trim() === ""}
              onClick={() => void create()}
            >
              {unconfirmed ? "Confirm previous creation" : "Create procedure"}
            </Button>
          </>
        }
      >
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
          {!source && <Field label="Summary" help="One line, shown when picking a procedure for a plan.">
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
      </Dialog>
    </>
  );
}
