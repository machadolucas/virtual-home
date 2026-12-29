import { useState, type RefObject } from "react";
import type { PlacementSymbol } from "@/house/model/placementSymbols";
import {
  INSTALLATION_MONTHS, installationDateLabel, readInstallationDate, startInstallationDate, switchInstallationDate,
} from "@/features/assets/installationDate";
import { useAction } from "@/features/settings/actionClient";
import { fillInstallationDates } from "@/server/actions/assets/installationDates";
import { Button, Checkbox, Dialog, Field, Input, SegmentedControl, Select } from "@/ui";

export type InstallationSelection = {
  accountId: string;
  skipped: number;
  rows: {
    assetId: string;
    updatedAtMs: number;
    precision: "unknown" | null;
    houseSymbol: PlacementSymbol | null;
    name: string;
    hint: string;
    hidden: boolean;
  }[];
};

const blank = { installedOn: null, installedOnPrecision: null };
type Mode = "year" | "month" | "exact";
const labels: Record<Mode, string> = { year: "Installation year", month: "Installation month", exact: "Installation date" };

/** No date is prefilled. Approximate dates retain their precision. */
export function FillInstallationDates({ today, selection, returnFocusRef, onCancel, onSaved }: {
  today: string;
  selection: InstallationSelection;
  returnFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const { rows, accountId, skipped } = selection;
  const [checked, setChecked] = useState(() => new Set(rows.filter(row => !row.hidden).map(row => row.assetId)));
  const [date, setDate] = useState(() => switchInstallationDate(startInstallationDate(blank), "year"));
  const mode: Mode = date.mode === "month" || date.mode === "exact" ? date.mode : "year";
  const { value } = readInstallationDate(date, blank);
  const day = value?.installedOn;
  const future = day && day > today;
  const save = useAction(fillInstallationDates, {
    messages: {
      equipment_account_changed: "Return to the account that selected the equipment.",
      equipment_changed: "The selection has changed. Close and refresh to check the latest dates.",
      installation_date_invalid: "Check the installation date.",
      installation_date_future: "Choose a date on or before today.",
    },
    successTitle: "Installation dates saved",
    successDescription: result => result.changedCount === 1 ? "Updated one unit." : `Updated ${result.changedCount} units.`,
    showErrorToast: false,
    onSuccess: onSaved,
  });
  const locked = save.pending || save.unconfirmed;
  function cancel() {
    if (save.pending || (save.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?"))) return;
    onCancel();
  }
  function submit() {
    if (!day || future || !checked.size || save.pending) return;
    save.run({ expectedAccountId: accountId, requestId: save.idempotencyKey, installedOn: day,
      installedOnPrecision: mode,
      selection: rows.filter(row => checked.has(row.assetId))
        .map(({ assetId, updatedAtMs, precision, houseSymbol }) => ({ assetId, updatedAtMs, precision, houseSymbol })),
    });
  }
  return <Dialog open hideClose title="Fill missing installation dates" returnFocusRef={returnFocusRef}
    description="Use one known date for the checked units. Existing dates, schedules and service history stay unchanged."
    onOpenChange={open => { if (!open) cancel(); }}
    footer={<>
      {save.error && <p role="alert" className="w-full text-sm text-overdue">{save.error}</p>}
      <Button className="min-h-11 md:min-h-9" variant="ghost" onClick={cancel} disabled={save.pending}>Cancel</Button>
      <Button className="min-h-11 md:min-h-9" variant="primary" loading={save.pending} onClick={submit}
        disabled={!day || Boolean(future) || !checked.size}>
        {save.unconfirmed ? "Confirm save" : `Update ${checked.size} ${checked.size === 1 ? "unit" : "units"}`}
      </Button>
    </>}>
    <div inert={locked} className="space-y-3">
      <SegmentedControl<Mode> ariaLabel="Date precision" value={mode} fullWidth
        className="[&_button]:min-h-11 sm:[&_button]:min-h-9"
        items={[{ value: "year", label: "Year" }, { value: "month", label: "Month" }, { value: "exact", label: "Exact day" }]}
        onValueChange={next => {
          save.reset();
          const draft = switchInstallationDate(date, next);
          if (next === "month" && !draft.month && date.mode === "year") {
            draft.month = { year: date.year ?? "", month: "" };
          }
          setDate(draft);
        }} />
      {mode === "month" && <Field label={labels.month} required>
        {({ id }) => <Select id={id} value={date.month?.month ?? ""} required placeholder="Choose a month…"
          onValueChange={month => { save.reset(); setDate({ ...date, month: { year: date.month?.year ?? "", month } }); }}
          options={INSTALLATION_MONTHS.map((label, index) => ({ label, value: String(index + 1).padStart(2, "0") }))} />}
      </Field>}
      <Field label={mode === "exact" ? labels.exact : labels.year} required error={future ? "Choose a date on or before today." :
        mode === "year" && date.year?.length === 4 && !day ? "Enter a valid year." : undefined}>
        {({ id, describedBy }) => mode !== "exact" ? (
          <Input id={id} aria-describedby={describedBy} required inputMode="numeric" maxLength={4}
            placeholder="YYYY" value={(mode === "year" ? date.year : date.month?.year) ?? ""} onChange={event => {
              save.reset();
              const year = event.target.value.replace(/\D/g, "");
              setDate(mode === "year" ? { ...date, year } : { ...date, month: { year, month: date.month?.month ?? "" } });
            }} />
        ) : (
          <Input id={id} aria-describedby={describedBy} required type="date" max={today}
            value={date.exact ?? ""} onChange={event => { save.reset(); setDate({ ...date, exact: event.target.value }); }} />
        )}
      </Field>
      <p role="status" className="text-sm font-medium">
        {checked.size} selected{day && !future && value ? ` · ${installationDateLabel(value)}` : ""}
        {skipped > 0 && <span className="block text-xs font-normal text-ink-2">{skipped} left out because they have dates or are not installed hardware.</span>}
      </p>
      <ul className="max-h-64 divide-y divide-line overflow-y-auto">
        {rows.map(row => <li key={row.assetId} className="py-1 [overflow-wrap:anywhere]">
          <Checkbox checked={checked.has(row.assetId)} label={row.name}
            hint={[row.hidden && "Hidden by filter", row.hint].filter(Boolean).join(" · ")}
            onCheckedChange={value => {
              save.reset();
              const next = new Set(checked);
              if (value === true) next.add(row.assetId);
              else next.delete(row.assetId);
              setChecked(next);
            }} />
        </li>)}
      </ul>
    </div>
  </Dialog>;
}
