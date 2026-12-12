"use client";
import Link from "next/link";
import type { PageInstructions } from "@/server/queries/maintenance/planFile";
import { Button } from "@/ui";

/** Replacing an option never replaces the version the person actually selected. */
export function refreshPageInstructions(options: PageInstructions[], chosen: PageInstructions, details: unknown) {
  if (!details || typeof details !== "object" || !("expected" in details) || details.expected !== chosen.id) return options;
  const others = options.filter(option => option.procedureId !== chosen.procedureId);
  const next = "current" in details ? details.current : null;
  if (!next || typeof next !== "object" ||
      !("procedureId" in next) || next.procedureId !== chosen.procedureId ||
      !("title" in next) || typeof next.title !== "string" ||
      !("id" in next) || typeof next.id !== "string" ||
      !("version" in next) || typeof next.version !== "number" ||
      !("steps" in next) || typeof next.steps !== "number" ||
      !("sourceAssetId" in next) || (next.sourceAssetId !== null && typeof next.sourceAssetId !== "string")) return others;
  return [{ procedureId: chosen.procedureId, title: next.title, id: next.id, version: next.version,
    steps: next.steps, sourceAssetId: next.sourceAssetId }, ...others];
}

export function PageInstructionChoices({ options, chosen, changed, wrongTarget, choose, revealConflict }: {
  options: PageInstructions[];
  chosen: PageInstructions | null;
  changed: boolean;
  wrongTarget: boolean;
  choose: (value: PageInstructions | null) => void;
  revealConflict: (element: HTMLDivElement | null) => void;
}) {
  if (!chosen && !options.length) return null;
  const offer = (option: PageInstructions, selected = false) => (
    <div key={option.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
        <Link href={`/procedures/${option.procedureId}?version=${encodeURIComponent(option.id)}`} scroll={false}
          className="text-accent-text underline">{option.title}</Link>
        <span className="text-ink-2"> · v{option.version} · {option.steps} {option.steps === 1 ? "step" : "steps"}
          {option.sourceAssetId && !wrongTarget && " · Written for this equipment"}</span>
      </div>
      {selected ? <Button size="sm" className="min-h-11 md:min-h-8" variant="ghost"
        onClick={() => choose(null)}>Remove instructions</Button>
        : <Button size="sm" className="min-h-11 md:min-h-8" aria-label={`Use steps from ${option.title}, version ${option.version}`}
            onClick={() => choose(option)}>Use steps</Button>}
    </div>
  );
  const showOptions = !chosen || changed || wrongTarget;
  return (
    <section aria-label="Instructions from this page" className="space-y-2 rounded-md border border-line p-3 text-sm">
      <p className="font-semibold">{chosen ? "Schedule instructions" : "Instructions from this page"}</p>
      {chosen && offer(chosen, true)}
      {chosen && (changed || wrongTarget) && <div role="alert" ref={revealConflict} tabIndex={-1}>
        {changed ? "These instructions changed or no longer cite this page. Review the available steps or remove the instructions."
          : "These steps were written for different equipment. Check the target or remove the instructions."}
      </div>}
      {showOptions && options[0] && offer(options[0])}
      {showOptions && options.length > 1 && <details className="space-y-2">
        <summary className="cursor-pointer text-accent-text">More instructions from this page ({options.length - 1})</summary>
        {options.slice(1).map(option => offer(option))}
      </details>}
      {chosen && !showOptions && <p className="text-xs text-ink-2">Each task uses the version published when the task is created.</p>}
    </section>
  );
}
