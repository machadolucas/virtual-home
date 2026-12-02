"use client";
/**
 * The schedule chooser, with plain-language explanations and a live preview of the next three due
 * dates.
 *
 * This control exists because the *difference between the kinds* is the hardest idea in the app
 * (§2.3), and it has to be legible before the plan is saved:
 *
 *  - "every 6 months after it was last done" drifts on purpose;
 *  - "every April and October" never drifts;
 *  - a seasonal window is a period, and missing it does not close the task.
 *
 * The preview is computed on the **server** (`previewSchedule`), by the same `computeNextDue` the
 * scheduler uses and in the household time zone. A preview computed in the browser's zone would
 * quietly be a different answer.
 */
import { useEffect, useId, useMemo, useState } from "react";
import { CalendarRange, ChevronDown, Info } from "lucide-react";
import { Badge, Button, Checkbox, Field, Input, RadioGroup, Select, Spinner } from "@/ui";
import type { RecurrenceUnit } from "@/domain/recurrence";
import { previewSchedule } from "@/server/actions/maintenance/plans";
import type { ExcerptInterval } from "./excerptInterval";
import { formatDate } from "./dueDate";
import {
  SCHEDULE_EXPLANATIONS,
  describeInterval,
  explanationFor,
  toRecurrenceRule,
  type ScheduleFormKind,
  type ScheduleFormState,
  type SchedulePreview,
} from "./schedule";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const UNITS: { value: RecurrenceUnit; label: string }[] = [
  { value: "day", label: "days" },
  { value: "week", label: "weeks" },
  { value: "month", label: "months" },
  { value: "year", label: "years" },
];

export interface SchedulePickerProps {
  value: ScheduleFormState;
  onChange: (next: ScheduleFormState) => void;
  /** The plan's anchor, so the preview can start from the right place. */
  anchorDate: string | null;
  firstDueDate?: string;
  showPreview?: boolean;
  compactChoices?: boolean;
  recurringOnly?: boolean;
  intervalSuggestion?: ExcerptInterval | null;
}

export function SchedulePicker({
  value, onChange, anchorDate, firstDueDate, showPreview = true, compactChoices = false, recurringOnly = false, intervalSuggestion,
}: SchedulePickerProps) {
  const radioName = useId();
  const [calendarChoicesOpen, setCalendarChoicesOpen] = useState(false);
  const choices = SCHEDULE_EXPLANATIONS.filter((entry) =>
    (!recurringOnly || entry.kind !== "one_off") && (!compactChoices || calendarChoicesOpen ||
      entry.kind === value.kind || entry.kind === "interval_from_completion" || entry.kind === "one_off"),
  );
  const ruleResult = useMemo(() => toRecurrenceRule(value), [value]);
  const offeredInterval = value.kind === "interval_from_completion" ? intervalSuggestion : null;
  const previewVisible = showPreview && value.kind !== "one_off";

  const explanation = explanationFor(value.kind);

  function patch(next: Partial<ScheduleFormState>): void {
    onChange({ ...value, ...next });
  }

  function toggleMonth(month: number): void {
    const has = value.months.includes(month);
    patch({
      months: has ? value.months.filter((m) => m !== month) : [...value.months, month].sort((a, b) => a - b),
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2">
        {!compactChoices && <legend className="text-sm font-semibold text-ink">How often?</legend>}
        <div id={`${radioName}-choices`}>
          <RadioGroup
            name={radioName}
            ariaLabel="Kind of schedule"
            value={value.kind}
            onValueChange={(next) => patch({ kind: next as ScheduleFormKind })}
            options={choices.map((entry) => ({
              value: entry.kind,
              label: compactChoices && entry.kind === "interval_from_completion" ? "Repeat after each completion" : entry.label,
              hint: entry.plain,
            }))}
          />
        </div>
        {compactChoices && (
          <Button
            variant="ghost"
            className="self-start"
            aria-expanded={calendarChoicesOpen}
            aria-controls={`${radioName}-choices`}
            iconTrailing={<ChevronDown aria-hidden="true" className={calendarChoicesOpen ? "rotate-180" : undefined} />}
            onClick={() => setCalendarChoicesOpen(!calendarChoicesOpen)}
          >
            Calendar and seasonal schedules
          </Button>
        )}
      </fieldset>

      {(!compactChoices || value.kind !== "interval_from_completion" && value.kind !== "one_off") && (
        <div className="rounded-md border border-line bg-surface-2 px-3 py-2.5">
          <p className="flex items-start gap-2 text-sm text-ink-2">
            <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-3" />
            <span>
              <span className="text-ink">{explanation.example}</span> {explanation.drift}
            </span>
          </p>
        </div>
      )}

      {value.kind === "interval_from_completion" || value.kind === "fixed_interval" ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Every" required>
            {({ id, describedBy }) => (
              <Input
                id={id}
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={value.every ?? ""}
                placeholder={recurringOnly ? "Enter a number" : undefined}
                aria-describedby={describedBy}
                onChange={(event) => patch({ every: event.target.value === "" ? null : Number(event.target.value) })}
              />
            )}
          </Field>
          <Field label="Unit" required>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={value.unit}
                onValueChange={(next) => patch({ unit: next as RecurrenceUnit })}
                options={UNITS}
              />
            )}
          </Field>
          {value.kind === "fixed_interval" ? (
            <Field
              label="Measured from"
              required
              help="The interval is recomputed from this date every time, so a short month never drags the series earlier."
            >
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  type="date"
                  value={value.anchorDate}
                  aria-describedby={describedBy}
                  onChange={(event) => patch({ anchorDate: event.target.value })}
                />
              )}
            </Field>
          ) : null}
        </div>
      ) : null}

      {offeredInterval && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-ink-2">From the selected text</span>
          <Button onClick={() => patch(offeredInterval)}>
            Use {describeInterval(offeredInterval.every, offeredInterval.unit)} after each completion
          </Button>
        </div>
      )}

      {value.kind === "fixed_monthly" ? (
        <div className="flex flex-col gap-3">
          <fieldset>
            <legend className="text-sm font-medium text-ink">Which months?</legend>
            <div className="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-6">
              {MONTHS.map((label, index) => (
                <Checkbox
                  key={label}
                  checked={value.months.includes(index + 1)}
                  onCheckedChange={() => toggleMonth(index + 1)}
                  label={label}
                />
              ))}
            </div>
            {!recurringOnly && value.months.length === 0 ? (
              <p className="mt-1 text-xs text-overdue">Pick at least one month.</p>
            ) : null}
          </fieldset>
          <Field label="Day of the month" required>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={String(value.dayOfMonth ?? "")}
                placeholder="Choose day"
                required
                onValueChange={(next) =>
                  patch({ dayOfMonth: next === "last" ? "last" : Number(next) })
                }
                options={[
                  ...Array.from({ length: 31 }, (_, i) => ({
                    value: String(i + 1),
                    label: `${i + 1}`,
                  })),
                  { value: "last", label: "Last day of the month" },
                ]}
              />
            )}
          </Field>
        </div>
      ) : null}

      {value.kind === "fixed_yearly" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Month" required>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={String(value.yearlyMonth ?? "")}
                placeholder="Choose month"
                required
                onValueChange={(next) => patch({ yearlyMonth: Number(next) })}
                options={MONTHS.map((label, index) => ({
                  value: String(index + 1),
                  label,
                }))}
              />
            )}
          </Field>
          <Field
            label="Day"
            required
            help="A day that does not exist in every year (29 February) is rejected; use “last day” instead."
          >
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={String(value.yearlyDay ?? "")}
                placeholder="Choose day"
                required
                onValueChange={(next) => patch({ yearlyDay: next === "last" ? "last" : Number(next) })}
                options={[
                  ...Array.from({ length: 31 }, (_, i) => ({
                    value: String(i + 1),
                    label: `${i + 1}`,
                  })),
                  { value: "last", label: "Last day of the month" },
                ]}
              />
            )}
          </Field>
        </div>
      ) : null}

      {value.kind === "seasonal_window" ? (
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Window opens (month)" required>
              {({ id }) => (
                <Select
                  id={id}
                  value={String(value.windowStart.month ?? "")}
                  placeholder="Choose opening month"
                  required
                  onValueChange={(next) =>
                    patch({ windowStart: { ...value.windowStart, month: Number(next) } })
                  }
                  options={MONTHS.map((label, index) => ({ value: String(index + 1), label }))}
                />
              )}
            </Field>
            <Field label="Opening day" required>
              {({ id }) => (
                <Select
                  id={id}
                  value={String(value.windowStart.day ?? "")}
                  placeholder="Choose opening day"
                  required
                  onValueChange={(next) =>
                    patch({
                      windowStart: {
                        ...value.windowStart,
                        day: next === "last" ? "last" : Number(next),
                      },
                    })
                  }
                  options={[
                    ...Array.from({ length: 31 }, (_, i) => ({
                      value: String(i + 1),
                      label: `${i + 1}`,
                    })),
                    { value: "last", label: "Last" },
                  ]}
                />
              )}
            </Field>
            <Field label="Window closes (month)" required>
              {({ id }) => (
                <Select
                  id={id}
                  value={String(value.windowEnd.month ?? "")}
                  placeholder="Choose closing month"
                  required
                  onValueChange={(next) =>
                    patch({ windowEnd: { ...value.windowEnd, month: Number(next) } })
                  }
                  options={MONTHS.map((label, index) => ({ value: String(index + 1), label }))}
                />
              )}
            </Field>
            <Field label="Closing day" required>
              {({ id }) => (
                <Select
                  id={id}
                  value={String(value.windowEnd.day ?? "")}
                  placeholder="Choose closing day"
                  required
                  onValueChange={(next) =>
                    patch({
                      windowEnd: {
                        ...value.windowEnd,
                        day: next === "last" ? "last" : Number(next),
                      },
                    })
                  }
                  options={[
                    ...Array.from({ length: 31 }, (_, i) => ({
                      value: String(i + 1),
                      label: `${i + 1}`,
                    })),
                    { value: "last", label: "Last" },
                  ]}
                />
              )}
            </Field>
          </div>
          <p className="text-xs text-ink-3">
            A window may run across New Year (15 November to 15 February); it then belongs to the
            year it starts in.
          </p>
          <Field label="When inside the window is it due?" required>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={value.dueOn ?? ""}
                placeholder="Choose when it is due"
                required
                onValueChange={(next) => patch({ dueOn: next as ScheduleFormState["dueOn"] })}
                options={[
                  { value: "window_start", label: "As soon as the window opens" },
                  { value: "window_end", label: "By the time it closes" },
                  { value: "after_start_days", label: "A number of days after it opens" },
                ]}
              />
            )}
          </Field>
          {value.dueOn === "after_start_days" ? (
            <Field label="Days after it opens" required>
              {({ id }) => (
                <Input
                  id={id}
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  value={value.afterStartDays ?? ""}
                  placeholder="Enter days"
                  required
                  onChange={(event) => patch({ afterStartDays: event.target.value === "" ? null : Number(event.target.value) })}
                />
              )}
            </Field>
          ) : null}
        </div>
      ) : null}

      {recurringOnly && !ruleResult.ok ? (
        (!offeredInterval || value.every !== null) && <p role="status" className="text-sm text-ink-2">{ruleResult.error}</p>
      )
        : (!ruleResult.ok || previewVisible) && <ScheduleDates ruleResult={ruleResult} anchorDate={anchorDate} firstDueDate={firstDueDate} />}
    </div>
  );
}

/** Shared by the schedule editor and a saved plan's starting-point form. */
export function ScheduleDates({ ruleResult, anchorDate, firstDueDate }: {
  ruleResult: ReturnType<typeof toRecurrenceRule>; anchorDate: string | null; firstDueDate?: string;
}) {
  const [preview, setPreview] = useState<{
    ruleJson: string;
    anchorDate: string | null;
    firstDueDate?: string;
    result: SchedulePreview | null;
  } | null>(null);
  const ruleJson = ruleResult.ok ? JSON.stringify(ruleResult.rule) : null;
  const currentPreview = preview !== null && preview.ruleJson === ruleJson && preview.anchorDate === anchorDate && preview.firstDueDate === firstDueDate
    ? preview
    : null;
  const previewResult = currentPreview?.result ?? null;
  const loading = ruleJson !== null && currentPreview === null;
  const unavailable = currentPreview !== null && previewResult === null;

  useEffect(() => {
    if (ruleJson === null) return;
    let cancelled = false;
    // Keep an earlier preview out of sight while the new rule or starting date is being checked.
    const timer = setTimeout(() => {
      void previewSchedule({ rule: JSON.parse(ruleJson), anchorDate, firstDueDate, count: 3 })
        .then((result) => {
          if (!cancelled) setPreview({ ruleJson, anchorDate, firstDueDate, result: result.ok ? result.data : null });
        })
        .catch(() => {
          if (!cancelled) setPreview({ ruleJson, anchorDate, firstDueDate, result: null });
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ruleJson, anchorDate, firstDueDate]);

  return <section className="rounded-md border border-line bg-surface-2 px-3 py-3">
    <h4 className="flex items-center gap-2 text-sm font-semibold text-ink">
      <CalendarRange aria-hidden="true" className="size-4 text-ink-3" />
      Next three dates
      {loading ? <Spinner /> : null}
    </h4>
    {!ruleResult.ok ? (
      <p className="mt-1 text-sm text-ink-3">{ruleResult.error}</p>
    ) : unavailable ? (
      <p className="mt-1 text-sm text-ink-2">
        The preview could not be worked out just now — it is computed on the server, in the
        household time zone. The schedule itself is fine and the plan can still be saved.
      </p>
    ) : previewResult === null ? (
      <p className="mt-1 text-sm text-ink-3">Working it out…</p>
    ) : previewResult.error !== null ? (
      <p className="mt-1 text-sm text-overdue">{previewResult.error}</p>
    ) : previewResult.entries.length === 0 ? (
      <p className="mt-1 text-sm text-ink-3">{previewResult.assumption}</p>
    ) : (
      <>
        <ol className="vh-tnum mt-2 flex flex-col gap-1 text-sm text-ink">
          {previewResult.entries.map((entry, index) => (
            <li key={`${entry.dueDate}-${index}`} className="flex flex-wrap items-baseline gap-2">
              <span>{formatDate(entry.dueDate)}</span>
              {entry.windowStartDate !== null && entry.windowEndDate !== null ? (
                <span className="text-xs text-ink-3">
                  window {formatDate(entry.windowStartDate)} – {formatDate(entry.windowEndDate)}
                </span>
              ) : null}
              {entry.missedSeriesDates.length > 0 ? (
                <Badge tone="unknown" size="sm">
                  {entry.missedSeriesDates.length} earlier date
                  {entry.missedSeriesDates.length === 1 ? "" : "s"} rolled over
                </Badge>
              ) : null}
            </li>
          ))}
        </ol>
        <p className="mt-2 text-xs text-ink-3">
          {previewResult.ruleText}. {previewResult.assumption}
        </p>
      </>
    )}
  </section>;
}
