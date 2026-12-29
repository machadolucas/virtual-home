"use client";
/** The server rechecks the receipt and follow-up inside the void transaction. */
import { useState } from "react";
import { Undo2 } from "lucide-react";
import { Button, Dialog, Field, Textarea } from "@/ui";
import { voidTaskCompletion } from "@/server/actions/maintenance/complete";
import { messageFor, useAction } from "./useAction";
import { formatDate } from "./dueDate";

export interface VoidDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  completionId: string;
  occurrenceId: string;
  receipt: string;
  successor: { id: string; title: string; dueDate: string } | null;
  hasMatchingTask?: boolean;
}

export function VoidDialog({
  open,
  onOpenChange,
  completionId,
  occurrenceId,
  receipt,
  successor,
  hasMatchingTask,
}: VoidDialogProps) {
  const [reason, setReason] = useState("");
  const { run, pending, failure, requestKey } = useAction(voidTaskCompletion, {
    success: "Completion voided. The task is open again.",
    inlineErrors: true,
    onDone: () => onOpenChange(false),
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!pending) onOpenChange(next); }}
      size="sm"
      title="Void this completion"
      description="This reopens the task and reverses any stock changes. The original entry stays in History."
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
            Keep it
          </Button>
          <Button
            variant="danger"
            loading={pending}
            disabled={reason.trim() === ""}
            icon={<Undo2 aria-hidden="true" />}
            onClick={() =>
              void run({
                completionId,
                occurrenceId,
                expectedSuccessorId: successor?.id ?? null,
                reason: reason.trim(),
                requestId: requestKey,
              })
            }
          >
            Void the completion
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-sm font-medium">{receipt}</p>
        {hasMatchingTask && (
          <p className="text-sm text-due">
            Another task with the same name and target is open. Voiding this completion will leave both tasks open.
          </p>
        )}
        {successor && (
          <p className="break-words text-sm text-ink-2">
            This will also cancel the follow-up “{successor.title}” due {formatDate(successor.dueDate)}.
          </p>
        )}
        <Field
          label="Why"
          required
          help="Shown next to the voided entry in History, permanently."
        >
          {({ id, describedBy, invalid, errorId }) => (
            <Textarea
              id={id}
              rows={2}
              disabled={pending}
              maxLength={500}
              value={reason}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              aria-errormessage={errorId}
              placeholder="Logged against the wrong unit"
              onChange={(event) => setReason(event.target.value)}
            />
          )}
        </Field>
        {failure !== null ? (
          <p role="alert" className="rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2 text-sm text-overdue">
            {messageFor(failure)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** The button plus its confirm dialog, for a server component to drop in. */
export function VoidCompletionButton(props: Omit<VoidDialogProps, "open" | "onOpenChange">) {
  // A refresh while the reason is being typed must never substitute a different follow-up.
  const [reviewed, setReviewed] = useState<typeof props | null>(null);
  return (
    <>
      <Button variant="danger" size="sm" icon={<Undo2 aria-hidden="true" />} onClick={() => setReviewed(props)}>
        Void this completion
      </Button>
      {reviewed && <VoidDialog {...reviewed} open onOpenChange={(open) => { if (!open) setReviewed(null); }} />}
    </>
  );
}
