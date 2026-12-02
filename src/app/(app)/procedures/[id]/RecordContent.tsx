import type { Metadata } from "next";
import Link from "next/link";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, Panel, buttonClasses } from "@/ui";
import { formatDate, formatInstant, formatMinutes } from "@/features/maintenance/dueDate";
import { formatQty } from "@/features/maintenance/materials";
import { ProcedureEquipmentNotes, ProcedureReadChecklist, ProcedureReferenceList } from "@/features/maintenance/ProcedureSupportingDetails";
import { procedureReferenceEditorValue } from "@/features/maintenance/procedureReferenceInput";
import type { ProcedureEditorProps } from "@/features/maintenance/ProcedureEditor";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { listMaterialOptions } from "@/server/queries/maintenance/plans";
import { loadProcedureDetail, type ProcedureDetail } from "@/server/queries/maintenance/procedures";
import { ProcedureSurface } from "./ProcedureRecordView";

export const metadata: Metadata = { title: "Procedure" };

/** Read the published instructions or a specific published version from history. */
export default async function ProcedurePage(props: {
  intercepted?: boolean;
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await props.params;
  const search = await props.searchParams;
  const requestedVersion = typeof search.version === "string" ? search.version : undefined;

  const session = await requireSessionPage(`/procedures/${id}`);
  const { db, tz } = maintenanceContext(session.user.id);

  const detail = loadProcedureDetail(db, id, requestedVersion);
  const surface = { id, version: requestedVersion ?? null, intercepted: props.intercepted ?? false };
  if (detail === null) return <ProcedureSurface {...surface}><p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p></ProcedureSurface>;

  const members = loadMembers(db, { includeInactive: true });
  const shown = detail.shown;
  const [firstTask, ...otherTasks] = detail.openTasks;
  const startVersion = search.version === undefined && detail.archivedAtMs === null &&
    shown?.status === "published" && shown.versionId === detail.currentVersionId
    ? encodeURIComponent(shown.versionId) : null;
  const history = detail.versions.filter((version) => version.status !== "draft");
  const schedules = detail.schedules;
  const scheduleAction = startVersion && (
    <Link href={`/plans/new?instructions=${startVersion}`}
      className={schedules.length ? "inline-flex min-h-11 items-center text-accent-text underline md:min-h-8" :
        `${buttonClasses({ variant: "secondary", size: "sm" })} min-h-11 md:min-h-8`}>
      {schedules.length ? "Create another schedule" : "Schedule maintenance"}
    </Link>
  );

  const editVersion = detail.editor?.version;
  const editor: Omit<ProcedureEditorProps, "onPublished"> | null = editVersion && detail.editor ? {
    procedureId: detail.id,
    expectedVersionId: editVersion.versionId,
    parts: listMaterialOptions(db),
    initial: {
      title: detail.title,
      summary: detail.summary ?? "",
      defaultEffortMinutes:
        detail.defaultEffortMinutes === null ? "" : String(detail.defaultEffortMinutes),
      prerequisites: editVersion.prerequisites ?? "",
      safetyNotes: editVersion.safetyNotes ?? "",
      steps: editVersion.steps.map((step) => ({
        title: step.title,
        bodyMd: step.bodyMd ?? "",
        expectedMinutes: step.expectedMinutes === null ? "" : String(step.expectedMinutes),
        isOptional: step.isOptional,
        warning: step.warning ?? "",
        checklist: step.checklist.map((item) => ({
          text: item.text,
          requiresValue: item.requiresValue,
          unit: item.unit,
        })),
      })),
      looseChecklist: editVersion.looseChecklist.map((item) => ({
        text: item.text,
        requiresValue: item.requiresValue,
        unit: item.unit,
      })),
      tools: editVersion.tools.map((tool) => ({
        name: tool.name,
        isRequired: tool.isRequired,
        notes: tool.notes ?? "",
      })),
      materials: detail.editor.materials.map((line) => ({
        partId: line.partId,
        qtyMilli: line.expectedQtyMilli,
        isRequired: line.isRequired,
      })),
      references: editVersion.references.map(procedureReferenceEditorValue),
      equipmentNotes: editVersion.equipmentNotes.map((note) => ({
        assetId: note.assetId ?? "",
        assetModelName: note.assetModelName ?? "",
        note: note.note,
      })),
    },
  } : null;

  return (
    <ProcedureSurface {...surface} view={{
      title: detail.title,
      summary: detail.summary,
      sourceEquipment: detail.sourceEquipment,
      editor,
      initialEditing: shown === null && editor !== null,
      publishedVersion: shown?.version ?? null,
      readActions: (
        <>
          {shown ? (
            <Badge tone={shown.versionId === detail.currentVersionId ? "ok" : "unknown"}>
              v{shown.version} · {shown.versionId === detail.currentVersionId ? "current" : "earlier"} version
            </Badge>
          ) : null}
          {requestedVersion !== undefined && detail.currentVersionId !== null ? (
            <Link href={`/procedures/${detail.id}`} prefetch={false} className={buttonClasses({ variant: "secondary", size: "sm" })}>
              View current procedure
            </Link>
          ) : null}
        </>
      ),
    }}>
      {history.length > 0 ? (
        <details className="rounded-lg border border-line bg-surface">
          <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
            Version history ({history.length})
          </summary>
          <ul className="border-t border-line">
            {history.map((version) => (
              <li
                key={version.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-4 py-2.5 last:border-b-0"
              >
                <span className="flex flex-wrap items-baseline gap-2 text-sm">
                  <Link
                    href={`/procedures/${detail.id}?version=${version.id}`}
                    prefetch={false}
                    aria-current={version.id === shown?.versionId ? "true" : undefined}
                    className="vh-tnum text-ink hover:text-accent-text hover:underline"
                  >
                    v{version.version}
                  </Link>
                  <Badge tone={version.id === detail.currentVersionId ? "ok" : "unknown"} size="sm">
                    {version.id === detail.currentVersionId ? "Current" : "Earlier"}
                  </Badge>
                  {version.changeNote !== null ? (
                    <span className="text-xs text-ink-2">{version.changeNote}</span>
                  ) : null}
                </span>
                <span className="vh-tnum text-xs text-ink-3">
                  {version.publishedAtMs === null
                    ? `created ${formatInstant(version.createdAtMs, tz)}`
                    : `${formatInstant(version.publishedAtMs, tz)}${
                        members.find((member) => member.id === version.publishedBy)?.name === undefined
                          ? ""
                          : ` by ${members.find((member) => member.id === version.publishedBy)?.name}`
                      }`}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {shown === null ? (
        <Panel title={requestedVersion === undefined ? "No published instructions" : "Version unavailable"}>
          <p className="text-sm text-ink-2">
            {requestedVersion === undefined ? "There are no published instructions for this procedure." : "This procedure has no published version at this address."}
          </p>
        </Panel>
      ) : (
        <Panel title="Instructions">
          <div className="flex flex-col gap-4 text-sm">
            {firstTask && (
              <section aria-label="Record checks and readings">
                <h3 className="font-semibold text-ink">Record checks and readings</h3>
                <ProcedureTaskLink task={firstTask} shownVersion={shown.version} />
                {otherTasks.length > 0 && <details>
                  <summary className="cursor-pointer py-2 text-sm text-accent-text">
                    {otherTasks.length} more open {otherTasks.length === 1 ? "task" : "tasks"}
                  </summary>
                  <ul>{otherTasks.map(task => <li key={task.id}>
                    <ProcedureTaskLink task={task} shownVersion={shown.version} />
                  </li>)}</ul>
                </details>}
              </section>
            )}
            {startVersion && (
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/tasks/new?instructions=${startVersion}`} className={firstTask ? "inline-flex min-h-11 items-center px-2 text-accent-text underline md:min-h-8" :
                  `${buttonClasses({ variant: "secondary", size: "sm" })} min-h-11 md:min-h-8`}>
                  {firstTask ? "Start another task" : "Start a task with these instructions"}
                </Link>
                {schedules.length === 0 ? scheduleAction : (
                  <section aria-label="Schedules using these instructions" className="mt-1 basis-full">
                    <h3 className="font-semibold text-ink">Schedules using these instructions</h3>
                    <ul>{schedules.slice(0, 2).map(plan => <li key={plan.id}><ProcedureScheduleLink plan={plan} /></li>)}</ul>
                    {schedules.length > 2 && <details>
                      <summary className="cursor-pointer py-2 text-accent-text">
                        {schedules.length - 2} more {schedules.length === 3 ? "schedule" : "schedules"}
                      </summary>
                      <ul>{schedules.slice(2).map(plan => <li key={plan.id}><ProcedureScheduleLink plan={plan} /></li>)}</ul>
                    </details>}
                    {scheduleAction}
                  </section>
                )}
              </div>
            )}
            {shown.safetyNotes !== null ? (
              <section>
                <h3 className="font-semibold text-ink">Safety</h3>
                <p className="mt-1 whitespace-pre-wrap text-ink-2">{shown.safetyNotes}</p>
              </section>
            ) : null}
            {shown.prerequisites !== null ? (
              <section>
                <h3 className="font-semibold text-ink">Before you start</h3>
                <p className="mt-1 whitespace-pre-wrap text-ink-2">{shown.prerequisites}</p>
              </section>
            ) : null}
            {shown.tools.length > 0 ? (
              <section>
                <h3 className="font-semibold text-ink">Tools</h3>
                <ul className="mt-1 space-y-1 text-ink-2">
                  {shown.tools.map((tool) => (
                    <li key={tool.id}>
                      <span className="font-medium">{tool.name}</span>{tool.isRequired ? "" : " (optional)"}
                      {tool.notes ? <span className="whitespace-pre-wrap"> · {tool.notes}</span> : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {detail.shownMaterials.length > 0 ? (
              <section>
                <h3 className="font-semibold text-ink">Materials</h3>
                <ul className="vh-tnum mt-1 text-ink-2">
                  {detail.shownMaterials.map((line) => (
                    <li key={line.partId}>
                      {line.partName}: {formatQty(line.expectedQtyMilli, line.unit)}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <section>
              <h3 className="font-semibold text-ink">Steps</h3>
              {shown.steps.length === 0 ? (
                <p className="mt-1 text-ink-3">This version has no steps.</p>
              ) : (
                <ol className="mt-2 flex flex-col gap-3">
                  {shown.steps.map((step, index) => (
                    <li key={step.id}>
                      <p className="font-medium text-ink">
                        <span className="vh-tnum mr-2 text-ink-3">{index + 1}</span>
                        {step.title}
                        {step.isOptional ? (
                          <span className="ml-2 text-xs text-ink-3">optional</span>
                        ) : null}
                        {formatMinutes(step.expectedMinutes) === null ? null : (
                          <span className="ml-2 text-xs text-ink-3">
                            {formatMinutes(step.expectedMinutes)}
                          </span>
                        )}
                      </p>
                      {step.warning !== null ? (
                        <p className="mt-0.5 text-xs text-due">{step.warning}</p>
                      ) : null}
                      {step.bodyMd !== null ? (
                        <p className="mt-0.5 whitespace-pre-wrap text-ink-2">{step.bodyMd}</p>
                      ) : null}
                      {step.checklist.length > 0 ? <ProcedureReadChecklist items={step.checklist} /> : null}
                    </li>
                  ))}
                </ol>
              )}
            </section>
            {shown.looseChecklist.length > 0 ? (
              <section>
                <h3 className="font-semibold text-ink">Final checks</h3>
                <ProcedureReadChecklist items={shown.looseChecklist} />
              </section>
            ) : null}
            {shown.equipmentNotes.length > 0 ? (
              <section>
                <h3 className="font-semibold text-ink">Notes about specific equipment</h3>
                <ProcedureEquipmentNotes notes={shown.equipmentNotes} />
              </section>
            ) : null}
            {shown.references.length > 0 ? (
              <section>
                <h3 className="font-semibold text-ink">References</h3>
                <ProcedureReferenceList references={shown.references} />
              </section>
            ) : null}
          </div>
        </Panel>
      )}
    </ProcedureSurface>
  );
}

function ProcedureScheduleLink({ plan }: { plan: ProcedureDetail["schedules"][number] }) {
  return (
    <Link href={{ pathname: `/plans/${plan.id}`, query: plan.needsSetup ? { view: "setup" } : undefined }} prefetch={false}
      className="flex min-h-11 flex-col justify-center py-1 text-accent-text hover:underline">
      <span className="font-medium">{plan.title}</span>
      <span className="text-xs text-ink-2">
        {[plan.target, plan.context, plan.recurrence, plan.paused ? "Paused" : "Active",
          plan.needsSetup ? "Set starting point" : null].filter(Boolean).join(" · ")}
      </span>
    </Link>
  );
}

function ProcedureTaskLink({ task, shownVersion }: {
  task: ProcedureDetail["openTasks"][number]; shownVersion: number;
}) {
  return (
    <Link href={`/tasks/${task.id}`} prefetch={false}
      className="flex min-h-11 flex-col justify-center py-1 text-accent-text hover:underline">
      <span className="font-medium">{task.title}</span>
      <span className="text-xs text-ink-2">
        {[`Due ${formatDate(task.dueDate)}`, task.equipment, task.system, task.place,
          task.version !== shownVersion && `Uses version ${task.version}`].filter(Boolean).join(" · ")}
      </span>
    </Link>
  );
}
