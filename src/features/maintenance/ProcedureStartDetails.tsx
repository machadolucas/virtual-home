"use client";
import Link from "next/link";
import { Button } from "@/ui";
import { procedureHref } from "./instructionSource";
import type { PublishedVersion } from "@/server/queries/maintenance/procedureStart";
import type { ActionFailure } from "./useAction";

/** Only accept a server verdict for the version still selected in this draft. */
export function changedTaskInstructions(failure: ActionFailure | null, expected: PublishedVersion | null) {
  const details = failure?.error === "task_instructions_changed" ? failure.details : null;
  if (!details || typeof details !== "object" || !("expected" in details) || details.expected !== expected?.id || !("current" in details)) return undefined;
  const current = details.current;
  if (current && typeof current === "object" && "id" in current && typeof current.id === "string" &&
    "version" in current && typeof current.version === "number") {
    const ids = "linkedEquipmentIds" in current ? current.linkedEquipmentIds : undefined;
    return { id: current.id, version: current.version,
      ...(Array.isArray(ids) && ids.every((id): id is string => typeof id === "string") ? { linkedEquipmentIds: ids } : {}) };
  }
  return null;
}

export function ProcedureStartDetails({ procedureId, title, sourceEquipment, fromEquipmentId, taskEntry, expected, latest, onChooseLatest, remove }: {
  procedureId: string; title: string; expected: PublishedVersion; latest: PublishedVersion | null;
  sourceEquipment?: string; taskEntry: boolean;
  fromEquipmentId?: string;
  onChooseLatest: (version: PublishedVersion) => void; remove: () => void;
}) {
  const changed = latest?.id !== expected.id;
  return (
    <section aria-label={taskEntry ? "Task instructions" : "Schedule instructions"} className="space-y-2 text-sm">
      <p><span className="font-semibold">Instructions</span> · {title} · v{expected.version}</p>
      {sourceEquipment && <p className="text-ink-2">Written for {sourceEquipment}</p>}
      {!taskEntry && <p className="text-ink-2">Each new task uses the version published when the task is created.</p>}
      {changed && (
        <div className="rounded-md border border-line bg-surface-2 p-3">
          <p role="status">{latest ? `Version ${latest.version} was published after these instructions. Review it before creating the ${taskEntry ? "task" : "plan"}.`
            : `These instructions are no longer available for new work. Choose another procedure under ${taskEntry ? "Repeat or add details" : "More plan details"}, or remove the instructions.`}</p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            {latest ? <>
              <Link href={procedureHref(procedureId, latest.id, fromEquipmentId ? [fromEquipmentId] : [])} scroll={false} className="text-accent-text underline">
                Review version {latest.version}
              </Link>
              <Button size="sm" onClick={() => onChooseLatest(latest)}>Use version {latest.version}</Button>
            </> : null}
            <Button size="sm" variant="ghost" onClick={remove}>Remove instructions</Button>
          </div>
        </div>
      )}
    </section>
  );
}
