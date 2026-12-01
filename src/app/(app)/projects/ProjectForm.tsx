"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { ProjectKind, ProjectStatus } from "@/db/schema/infrastructure";
// The enum *values* come from the client-safe mirrors, so drizzle stays out of the browser bundle.
import { PROJECT_KINDS, PROJECT_STATUSES } from "@/features/projects/wire";
import { readPrice } from "@/features/inventory/units";
import { confirmDiscardEdits } from "@/features/forms/unsaved";
import { useAction } from "@/features/settings/actionClient";
import {
  PROJECT_KIND_LABEL,
  PROJECT_STATUS_LABEL,
  formatCents,
} from "@/features/projects/labels";
import { createProject, updateProject } from "@/server/actions/infrastructure/projects";
import { Button, Field, Input, Panel, Select, Textarea } from "@/ui";

export interface ProjectFormValues {
  id?: string;
  currency: string;
  name: string;
  kind: ProjectKind;
  status: ProjectStatus;
  startedOn: string;
  endedOn: string;
  budget: string;
  actualCost: string;
  summary: string;
  notes: string;
}

export const EMPTY_PROJECT: ProjectFormValues = {
  currency: "EUR",
  name: "",
  kind: "renovation",
  status: "idea",
  startedOn: "",
  endedOn: "",
  budget: "",
  actualCost: "",
  summary: "",
  notes: "",
};

/**
 * One form for both creating and editing, because the fields are identical and two copies would
 * drift.
 *
 * Money is typed as a human types it ("1 234,50", "1234.50 €") and parsed to integer cents on
 * submit; an unparseable amount blocks the submit with a message rather than quietly becoming
 * zero, because a budget of 0 € and an unrecorded budget mean very different things.
 */
export function ProjectForm({
  initial,
  submitLabel,
  onFinish,
}: {
  initial: ProjectFormValues;
  submitLabel: string;
  onFinish?: () => void;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<ProjectFormValues>(initial);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const budget = readPrice(values.budget);
  const actualCost = readPrice(values.actualCost);

  const editing = initial.id !== undefined;
  const create = useAction(createProject, {
    successTitle: "Project created",
    messages: {
      ended_without_started: "Enter a start date for this project before setting its end date.",
      ended_before_started: "The end date must be on or after the start date.",
    },
    onError: () => setDetailsOpen(true),
    onSuccess: (data) => router.push(`/projects/${data.id}`),
  });
  const update = useAction(updateProject, {
    successTitle: "Project saved",
    onSuccess: () => {
      onFinish?.();
      router.refresh();
    },
  });
  const active = editing ? update : create;
  const showDetails = editing || detailsOpen;
  const hiddenDetailsError = !showDetails && (
    budget.error || actualCost.error || Object.keys(active.fieldErrors).some((key) => key !== "name")
  );

  const set = <K extends keyof ProjectFormValues>(key: K, value: ProjectFormValues[K]): void =>
    setValues((v) => ({ ...v, [key]: value }));

  const submit = (): void => {
    if (budget.error || actualCost.error) return;
    const payload = {
      name: values.name,
      kind: values.kind,
      status: values.status,
      startedOn: values.startedOn === "" ? null : values.startedOn,
      endedOn: values.endedOn === "" ? null : values.endedOn,
      budgetCents: budget.cents,
      actualCostCents: actualCost.cents,
      currency: initial.currency,
      summary: values.summary,
      notes: values.notes,
    };
    if (editing) update.run({ ...payload, id: initial.id as string });
    else create.run({ ...payload, idempotencyKey: create.idempotencyKey });
  };

  const fieldError = (key: string): string | undefined => active.fieldErrors[key]?.[0];

  return (
    <Panel
      title={editing ? "Details" : undefined}
      subtitle={editing ? `Costs in ${initial.currency} · Household calendar dates` : undefined}
      footer={
        active.error ? (
          <span role="alert" className="text-overdue">
            {active.error}
          </span>
        ) : null
      }
    >
      <form data-unsaved ref={formRef}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label="Name" required error={fieldError("name")}>
          {({ id, describedBy, invalid, errorId }) => (
            <Input
              id={id}
              value={values.name}
              disabled={active.pending}
              onChange={(e) => set("name", e.target.value)}
              aria-describedby={describedBy}
              aria-invalid={invalid}
              aria-errormessage={errorId}
              required
              maxLength={200}
              placeholder="Bathroom renovation"
            />
          )}
        </Field>

        {!editing && (
          <Button
            type="button"
            variant="secondary"
            size="lg"
            fullWidth
            disabled={active.pending}
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={() => setDetailsOpen(!detailsOpen)}
            iconTrailing={<ChevronDown aria-hidden="true" className={detailsOpen ? "size-4 rotate-180" : "size-4"} />}
          >
            <span>Project details</span>
            <span className="ml-auto text-xs font-normal text-ink-3">
              {PROJECT_KIND_LABEL[values.kind]} · {PROJECT_STATUS_LABEL[values.status]}
            </span>
          </Button>
        )}
        {hiddenDetailsError && (
          <p role="alert" className="text-sm text-overdue">Open Project details to review the highlighted fields.</p>
        )}
        <fieldset
          disabled={active.pending}
          id={detailsId}
          hidden={!showDetails}
          className="min-w-0 space-y-4"
          onInvalidCapture={() => setDetailsOpen(true)}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Project type" error={fieldError("kind")}>
              {({ id, describedBy, invalid }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  invalid={invalid}
                  value={values.kind}
                  onValueChange={(v) => set("kind", v as ProjectKind)}
                  options={PROJECT_KINDS.map((k) => ({ value: k, label: PROJECT_KIND_LABEL[k] }))}
                />
              )}
            </Field>
            <Field
              label="Status"
              help={values.status === "done" ? "The project timeline shows the maintenance completions you link to it." : undefined}
              error={fieldError("status")}
            >
              {({ id, describedBy, invalid }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  invalid={invalid}
                  value={values.status}
                  onValueChange={(v) => set("status", v as ProjectStatus)}
                  options={PROJECT_STATUSES.map((s) => ({
                    value: s,
                    label: PROJECT_STATUS_LABEL[s],
                  }))}
                />
              )}
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Started on" error={fieldError("startedOn")}>
              {({ id, describedBy, invalid, errorId }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  aria-errormessage={errorId}
                  type="date"
                  value={values.startedOn}
                  onChange={(e) => set("startedOn", e.target.value)}
                />
              )}
            </Field>
            <Field
              label="Ended on"
              help="An end date needs a start date."
              error={fieldError("endedOn")}
            >
              {({ id, describedBy, invalid, errorId }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  aria-errormessage={errorId}
                  type="date"
                  value={values.endedOn}
                  onChange={(e) => set("endedOn", e.target.value)}
                />
              )}
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Budget"
              help={values.budget.trim() === "" ? "Leave empty if there was no budget." : undefined}
              error={budget.error ?? fieldError("budgetCents")}
            >
              {({ id, describedBy, invalid, errorId }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  aria-errormessage={errorId}
                  inputMode="decimal"
                  value={values.budget}
                  onChange={(e) => set("budget", e.target.value)}
                  trailing={<span className="text-xs text-ink-3">{initial.currency === "EUR" ? "€" : initial.currency}</span>}
                  placeholder="4 500,00"
                />
              )}
            </Field>
            <Field label="Actual cost" error={actualCost.error ?? fieldError("actualCostCents")}>
              {({ id, describedBy, invalid, errorId }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  aria-errormessage={errorId}
                  inputMode="decimal"
                  value={values.actualCost}
                  onChange={(e) => set("actualCost", e.target.value)}
                  trailing={<span className="text-xs text-ink-3">{initial.currency === "EUR" ? "€" : initial.currency}</span>}
                  placeholder="4 812,40"
                />
              )}
            </Field>
          </div>

          <Field label="Summary" help="One or two lines, shown in the list." error={fieldError("summary")}>
            {({ id, describedBy, invalid, errorId }) => (
              <Textarea
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-errormessage={errorId}
                rows={2}
                maxLength={1000}
                value={values.summary}
                onChange={(e) => set("summary", e.target.value)}
              />
            )}
          </Field>

          <Field label="Notes" error={fieldError("notes")}>
            {({ id, describedBy, invalid, errorId }) => (
              <Textarea
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                aria-errormessage={errorId}
                rows={6}
                maxLength={8000}
                value={values.notes}
                onChange={(e) => set("notes", e.target.value)}
              />
            )}
          </Field>
        </fieldset>

        <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-line bg-surface/95 py-3 backdrop-blur">
          <Button type="submit" variant="primary" loading={active.pending} disabled={Boolean(budget.error || actualCost.error)}>
            {submitLabel}
          </Button>
          <Button data-discard-editor={onFinish ? undefined : true} type="button" variant="ghost" disabled={active.pending}
            onClick={() => {
              if (!onFinish) router.back();
              else if (confirmDiscardEdits(formRef.current)) onFinish();
            }}>
            {onFinish ? "Discard changes" : "Cancel"}
          </Button>
          {showDetails && budget.cents !== null ? (
            <span className="text-xs text-ink-3">
              Budget · {formatCents(budget.cents, initial.currency)}
            </span>
          ) : null}
        </div>
      </form>
    </Panel>
  );
}
