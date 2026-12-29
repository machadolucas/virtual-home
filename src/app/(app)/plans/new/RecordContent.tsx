import Link from "next/link";
import { redirect } from "next/navigation";
import { RecordSurface } from "@/features/records/RecordSurface";
import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { PlanForm } from "@/features/maintenance/PlanForm";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadProcedureOptions, loadProviders, listMaterialOptions } from "@/server/queries/maintenance/plans";
import { readScheduleFileStart } from "@/server/queries/maintenance/planFile";
import { citedFileHref, parseFilePage } from "@/features/maintenance/fileScheduleSource";
import { readProcedureStart } from "@/server/queries/maintenance/procedureStart";
import { readRepeatWork } from "@/server/queries/maintenance/repeatWork";
import { parseInstructionSource, procedureHref } from "@/features/maintenance/instructionSource";
import { listPlanTargets } from "@/server/queries/maintenance/targets";

export const metadata: Metadata = { title: "New plan" };

// A draft is scoped to the link that started it, even after changing its target.
const entrySources = ["repeat", "filePage", "instructions", "system", "equipment"] as const;

/** Today and Plans share the same target catalog and authoring controls. */
export default async function NewPlanPage({ taskSearchParams, planSearchParams, intercepted = false }: {
  taskSearchParams?: PageProps<"/tasks/new">["searchParams"];
  planSearchParams?: PageProps<"/plans/new">["searchParams"];
  intercepted?: boolean;
}) {
  const taskEntry = taskSearchParams !== undefined;
  const href = taskEntry ? "/tasks/new" : "/plans/new";
  const session = await requireSessionPage(href);
  const { db, today } = maintenanceContext(session.user.id);

  const search = await (taskSearchParams ?? planSearchParams);
  const name = entrySources.find(key => search?.[key] !== undefined) ?? "equipment";
  const value = search?.[name] ?? null;
  const exclude = entrySources.filter(key => key !== name);
  const maxLength = name === "filePage" ? 135 : name === "instructions" ? 129 : 64;
  if (Array.isArray(value) || (value !== null && value.length > maxLength) ||
      exclude.some(key => search?.[key] !== undefined)) {
    redirect(`${href}?${name}=`);
  }
  const filePage = name === "filePage" ? value : null;
  const instructions = name === "instructions" ? value : null;
  const system = name === "system" ? value : null;
  const equipment = name === "equipment" ? value : null;
  const citation = filePage && !taskEntry ? parseFilePage(filePage) : null;
  const file = citation ? readScheduleFileStart(db, citation.fileId, citation.page) : null;
  const entry = instructions ? parseInstructionSource(instructions) : null;
  const repeat = name === "repeat" && value && taskEntry ? readRepeatWork(db, value) : null;
  const versionId = repeat?.procedureVersionId ?? entry?.versionId;
  const source = versionId ? readProcedureStart(db, versionId) : null;
  const origin = source?.sourceEquipment ? undefined : entry?.fromEquipmentId;
  const unavailableInstructions = instructions !== null && !source;
  const unavailableFile = filePage !== null && !file;
  const targets = unavailableInstructions || unavailableFile ? [] : listPlanTargets(db);
  const sourceUnitId = source?.sourceEquipment?.id ?? equipment;
  const target = repeat?.target ?? (system ? `system:${system}` : sourceUnitId ? `asset:${sourceUnitId}` : null);
  const selected = target ? targets.find(option => option.value === target) : undefined;

  const form = name === "repeat" && (!repeat || !selected) ? (
    <PageScroll>
      <p role="status">This receipt is no longer available for new work.</p>
      <Link className="text-accent-text underline" href="/history">View history</Link>
    </PageScroll>
  ) : unavailableFile ? (
    <PageScroll>
      <p role="status">This link does not identify an available source for a maintenance schedule.</p>
      {citation ? <Link className="text-accent-text underline" href={citedFileHref(citation.fileId, citation.page)}>Open the source file</Link>
        : <Link className="text-accent-text underline" href="/documents">Browse documents</Link>}
    </PageScroll>
  ) : unavailableInstructions ? (
    <PageScroll>
      <p role="status">This link does not identify a published procedure.</p>
      <Link className="text-accent-text underline" href="/procedures">Find instructions</Link>
    </PageScroll>
  ) : (
    <PageScroll>
      <PlanForm key={session.user.id} accountId={session.user.id}
        mode="create"
        taskEntry={taskEntry}
        repeatStart={repeat ?? undefined}
        targets={targets}
        procedureStart={source ? { ...source, fromEquipmentId: origin } : undefined}
        fileStart={file ? { ...file, fromEquipmentId: citation?.fromEquipmentId, expectedAccountId: session.user.id } : undefined}
        initial={{ title: repeat?.title ?? source?.title, procedureId: source?.procedureId, target: selected?.value }}
        unavailableTarget={selected ? undefined : system !== null ? "system" : sourceUnitId !== null ? "equipment" : undefined}
        procedures={loadProcedureOptions(db, { includeLinkedEquipment: Boolean(source) })}
        parts={listMaterialOptions(db)}
        providers={loadProviders(db).map((provider) => ({
          value: provider.id,
          label: provider.name,
          hint: provider.trade ?? undefined,
        }))}
        members={loadMembers(db).map((member) => ({ id: member.id, name: member.name }))}
        today={today}
        anchorDate={null}
        askSetup
      />
    </PageScroll>
  );
  const title = taskEntry
    ? repeat ? "Do again" : source ? `Add work from ${source.title}` : selected ? `Add work for ${selected.label}` : "Add work"
    : file ? `Schedule from ${file.name}${file.page === null ? "" : ` · page ${file.page}`}` : source ? `Schedule maintenance from ${source.title}` : selected ? `Schedule maintenance for ${selected.label}` : "New maintenance plan";
  const hub = repeat ? `/history/completions/${encodeURIComponent(repeat.completionId)}` as const
    : file ? citedFileHref(file.fileId, file.page, citation?.fromEquipmentId)
    : source ? procedureHref(source.procedureId, undefined, origin ? [origin] : [])
    : system && selected ? `/equipment/systems?system=${encodeURIComponent(system)}`
    : taskEntry ? "/today" : "/plans";
  return (
    <RecordSurface href={href} hub={hub} title={title}
      queryView={{ name, value, exclude }} compact intercepted={intercepted}>
      {form}
    </RecordSurface>
  );
}
