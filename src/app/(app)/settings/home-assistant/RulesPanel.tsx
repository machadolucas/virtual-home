"use client";

import { usePathname, useRouter } from "next/navigation";
import { useLayoutEffect, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { CONDITION_RULE_KINDS, PRIORITIES, type ConditionRuleKind } from "@/db/schema";
import { Badge, Button, Dialog, Field, IconButton, Input, Select, Switch } from "@/ui";
import { useAction } from "@/features/settings/actionClient";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import {
  deleteConditionRule,
  setConditionRuleEnabled,
  upsertConditionRule,
} from "@/server/actions/ha/rules";

import { RuleEntityPicker } from "./RuleEntityPicker";

const ruleErrors = {
  ha_link_account_changed: "Sign back in with the account that opened this rule.",
  rule_changed: "This rule changed. Reload the page before editing it again.",
  rule_thresholds_invalid: "The clear level must be higher than the low level, including household defaults.",
  rule_battery_unavailable: "That reading is no longer monitored. Choose a current battery level.",
  rule_already_enabled: "An active battery rule already covers this exact target. Edit it or turn it off first.",
  rule_open_episode: "Turn this rule off before changing what it watches. Its existing tasks will stay open.",
  rule_open_supply: "Open work uses this rule’s supply. Finish or close that work before changing the supply.",
  rule_open_override: "Another rule still has an open alert or task here. Review that work or leave this rule off.",
};

const NO_TARGET = "__none";

export interface RuleView {
  updatedAtMs: number;
  id: string;
  name: string;
  kind: string;
  scope: string;
  enabled: boolean;
  thresholdPct: number | null;
  clearThresholdPct: number | null;
  sustainMinutes: number | null;
  clearSustainMinutes: number | null;
  assetId: string | null;
  assetName: string | null;
  haEntityRegistryId: string | null;
  entityId: string | null;
  defaultPartId: string | null;
  defaultPartName: string | null;
  titleTemplate: string;
  priority: string;
}

export interface RuleChoice {
  value: string;
  label: string;
  hint?: string;
}

const KIND_LABEL: Record<ConditionRuleKind, string> = {
  low_battery: "Low battery",
  unavailable_device: "Device unavailable",
  threshold_below: "Reading below a value",
  threshold_above: "Reading above a value",
};

/**
 * What each kind's numbers actually mean.
 *
 * The panel used to describe every rule as a battery percentage — "Below 15 %, clears above 30 %" —
 * whatever its kind, and filled the blanks with the household *battery* defaults. For three of the
 * four kinds that was a sentence about numbers the rule does not have and a fallback that does not
 * apply to it, so each kind carries its own wording here.
 */
interface KindCopy {
  /** Whether the two threshold fields mean anything for this kind. */
  hasThresholds: boolean;
  /** Suffix inside the threshold inputs. `condition_rule` stores both as 0–100 integers. */
  unit: string;
  lowLabel: string;
  clearLabel: string;
  lowHelp: string;
  clearHelp: string;
  /**
   * Whether a blank threshold falls back to `household_setting`. Only `low_battery` does:
   * `resolveRule` in `src/domain/condition.ts` reads those columns for that kind alone.
   */
  usesHouseholdDefaults: boolean;
}

const KIND_COPY: Record<ConditionRuleKind, KindCopy> = {
  low_battery: {
    hasThresholds: true,
    unit: "%",
    lowLabel: "Low at or below",
    clearLabel: "Clears at or above",
    lowHelp: "Blank uses the household default.",
    clearHelp: "Must be above the low level. Blank uses the household default.",
    usesHouseholdDefaults: true,
  },
  unavailable_device: {
    hasThresholds: false,
    unit: "",
    lowLabel: "Low level",
    clearLabel: "Clear level",
    lowHelp: "",
    clearHelp: "",
    usesHouseholdDefaults: false,
  },
  threshold_below: {
    hasThresholds: true,
    unit: "%",
    lowLabel: "Opens below",
    clearLabel: "Clears above",
    lowHelp: "Blank means no level is set — this kind has no household fallback.",
    clearHelp:
      "Must be above the opening level; the database enforces that gap. Blank means no clear level is set.",
    usesHouseholdDefaults: false,
  },
  threshold_above: {
    hasThresholds: true,
    unit: "%",
    lowLabel: "Opens above",
    clearLabel: "Clear level",
    lowHelp: "Blank means no level is set — this kind has no household fallback.",
    clearHelp:
      "The database requires the clear level to be the higher of the two numbers, whichever way round this kind reads. Blank means no clear level is set.",
    usesHouseholdDefaults: false,
  },
};

/**
 * `resolveRule` matches on `kind = 'low_battery'` at every level of its precedence chain, so a
 * rule of any other kind is stored and shown but never evaluated. Saying so is cheaper than
 * letting somebody build a rule and wait for a task that cannot arrive.
 */
function evaluatedYet(kind: ConditionRuleKind): boolean {
  return kind === "low_battery";
}

/**
 * Condition rules: what turns a Home Assistant reading into a task.
 *
 * The panel says out loud what the household defaults are, because a rule with blank thresholds is
 * not a rule with no thresholds — it falls back to the household settings, and a blank field that
 * silently means "15 %" is the kind of thing nobody discovers until a battery dies.
 */
export function RulesPanel({
  rules,
  assets,
  accountId,
  parts,
  householdDefaults,
}: {
  rules: readonly RuleView[];
  assets: readonly RuleChoice[];
  accountId: string;
  parts: readonly RuleChoice[];
  householdDefaults: {
    thresholdPct: number;
    clearPct: number;
    sustainMinutes: number;
    clearSustainMinutes: number;
  };
}) {
  const pathname = usePathname();
  const [query, setQuery] = useState("");
  const terms = searchTerms(query);
  const visible = rules.filter(rule => matchesSearchTerms(terms, [
    rule.name, rule.entityId, rule.assetName, rule.defaultPartName, rule.titleTemplate,
    rule.scope === "all_batteries" ? "every battery" : null,
    KIND_LABEL[rule.kind as ConditionRuleKind] ?? rule.kind, rule.enabled ? "enabled" : "paused disabled",
  ]));
  useLayoutEffect(() => {
    // Keep the app header and navigation fixed. Browser hash scrolling can
    // move hidden-overflow ancestors as well as the actual Settings page.
    if (pathname !== "/settings/home-assistant") return;
    const id = location.hash.slice(1);
    if (id !== "ha-rules" && !id.startsWith("rule-")) return;
    const target = document.getElementById(id) ?? document.getElementById("ha-rules");
    const page = target?.closest<HTMLElement>("[data-page-scroll]");
    if (!target || !page) return;
    target.focus({ preventScroll: true });
    page.scrollTop += target.getBoundingClientRect().top - page.getBoundingClientRect().top - 32;
  }, [pathname]);
  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-prose text-sm leading-6 text-ink-2">
        Low-battery tasks open at or below <strong>{householdDefaults.thresholdPct}%</strong> for{" "}
        {householdDefaults.sustainMinutes} min. The alert clears at or above{" "}
        <strong>{householdDefaults.clearPct}%</strong> for {householdDefaults.clearSustainMinutes} min.
        These household defaults apply wherever a battery rule leaves a field blank.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <RuleDialog
          assets={assets}
          accountId={accountId}
          defaults={householdDefaults}
          parts={parts}
          triggerLabel="New rule"
          onCreated={() => setQuery("")}
          initial={{
            name: "Low battery",
            kind: "low_battery",
            scope: "all_batteries",
            assetId: "",
            assetLabel: "",
            haEntityRegistryId: "",
            entityLabel: "",
            thresholdPct: "",
            clearThresholdPct: "",
            sustainMinutes: "",
            clearSustainMinutes: "",
            defaultPartId: "",
            priority: "normal",
            titleTemplate: "Replace battery: {{asset}}",
            enabled: true,
          }}
        />
        <span className="text-xs text-ink-3">
          Turning off a rule stops its alerts. Existing tasks stay open.
        </span>
      </div>
      {(rules.length > 1 || query) && <div className="flex flex-wrap items-center gap-2">
        <Input type="search" value={query} onChange={event => setQuery(event.target.value)}
          aria-label="Filter reminder rules" placeholder="Rule, equipment, reading or supply"
          className="min-h-11 min-w-0 flex-1 sm:min-h-9" />
        {query && <Button variant="ghost" size="sm" onClick={() => setQuery("")}>Clear filter</Button>}
      </div>}
      {query && <p role="status" className="text-sm text-ink-2">
        {visible.length ? `${visible.length} of ${rules.length} rules` : "No matching rules."}
      </p>}
      {rules.length === 0 ? (
        <p className="text-sm text-ink-3">
          No rules yet. Add one to turn low readings into tasks for linked equipment.
        </p>
      ) : visible.length === 0 ? null : (
        <ul className="flex list-none flex-col divide-y divide-line rounded-md border border-line">
          {visible.map((rule) => (
            <li key={rule.id} id={`rule-${rule.id}`} tabIndex={-1}
              className="flex scroll-mt-24 flex-col gap-1.5 px-3 py-3 focus:bg-surface-2 target:bg-surface-2 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-ink">{rule.name}</span>
                <Badge tone="neutral" size="sm">
                  {KIND_LABEL[rule.kind as ConditionRuleKind] ?? rule.kind}
                </Badge>
                <Badge tone="neutral" size="sm" className="h-auto min-h-5 max-w-full whitespace-normal [overflow-wrap:anywhere]">
                  {rule.scope === "all_batteries"
                    ? "Every battery"
                    : rule.scope === "asset"
                      ? (rule.assetName ?? "one unit")
                      : (rule.entityId ?? "one entity")}
                </Badge>
                <span className="ml-auto flex items-center gap-1">
                  <ToggleRule rule={rule} accountId={accountId} />
                  <RuleDialog
                    assets={assets}
                    accountId={accountId}
                    defaults={householdDefaults}
                    parts={parts}
                    triggerLabel={`Edit ${rule.name}`}
                    iconOnly
                    initial={{
                      ruleId: rule.id,
                      updatedAtMs: rule.updatedAtMs,
                      name: rule.name,
                      kind: rule.kind as ConditionRuleKind,
                      scope: rule.scope as "all_batteries" | "asset" | "entity",
                      assetId: rule.assetId ?? "",
                      assetLabel: rule.assetName ?? "",
                      haEntityRegistryId: rule.haEntityRegistryId ?? "",
                      entityLabel: rule.entityId ?? "",
                      thresholdPct: rule.thresholdPct === null ? "" : String(rule.thresholdPct),
                      clearThresholdPct:
                        rule.clearThresholdPct === null ? "" : String(rule.clearThresholdPct),
                      sustainMinutes:
                        rule.sustainMinutes === null ? "" : String(rule.sustainMinutes),
                      clearSustainMinutes:
                        rule.clearSustainMinutes === null
                          ? ""
                          : String(rule.clearSustainMinutes),
                      defaultPartId: rule.defaultPartId ?? "",
                      priority: rule.priority,
                      titleTemplate: rule.titleTemplate,
                      enabled: rule.enabled,
                    }}
                  />
                  <DeleteRule rule={rule} accountId={accountId} />
                </span>
              </div>

              <p className="vh-tnum text-xs leading-5 text-ink-2">
                {ruleSummary(rule, householdDefaults)}
              </p>
              {evaluatedYet(rule.kind as ConditionRuleKind) ? null : (
                <p className="flex items-start gap-1.5 text-xs leading-5 text-stale">
                  <span aria-hidden="true">&#9888;</span>
                  <span>
                    Nothing evaluates this kind yet — only low-battery rules are matched against
                    readings, so this one is recorded but will not open a task.
                  </span>
                </p>
              )}
              <details className="text-xs leading-5 text-ink-2">
                <summary className="min-h-11 cursor-pointer py-3 font-medium text-accent-text sm:min-h-8 sm:py-1.5">
                  Task details · {rule.priority} priority{rule.defaultPartName && ` · ${rule.defaultPartName}`}
                </summary>
                <p>Title template · {rule.titleTemplate}</p>
                <p>{rule.defaultPartName === null
                  ? "Uses supplies configured for this task on the equipment."
                  : `If the task has no other supplies, it uses one unit of ${rule.defaultPartName}.`}</p>
              </details>
            </li>
          ))}
        </ul>
      )}

    </div>
  );
}

interface RuleDraft {
  ruleId?: string;
  updatedAtMs?: number;
  name: string;
  kind: ConditionRuleKind;
  scope: "all_batteries" | "asset" | "entity";
  assetId: string;
  assetLabel: string;
  haEntityRegistryId: string;
  /** Preserve the address even if the registry stops listing this reading. */
  entityLabel: string;
  thresholdPct: string;
  clearThresholdPct: string;
  sustainMinutes: string;
  clearSustainMinutes: string;
  defaultPartId: string;
  priority: string;
  titleTemplate: string;
  enabled: boolean;
}

function RuleDialog({
  initial,
  onCreated,
  defaults,
  assets,
  accountId,
  parts,
  triggerLabel,
  iconOnly = false,
}: {
  initial: RuleDraft;
  onCreated?: () => void;
  assets: readonly RuleChoice[];
  accountId: string;
  defaults: HouseholdDefaults;
  parts: readonly RuleChoice[];
  triggerLabel: string;
  iconOnly?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ ...initial, accountId });
  const [choosing, setChoosing] = useState(false);
  const editing = initial.ruleId !== undefined;

  const call = useAction(upsertConditionRule, {
    messages: ruleErrors,
    successTitle: editing ? "Rule saved" : "Rule created",
    onSuccess: () => {
      setOpen(false);
      if (!editing) onCreated?.();
      router.refresh();
    },
  });

  const set = <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]): void =>
    setDraft((current) => ({ ...current, [key]: value }));

  const copy = KIND_COPY[draft.kind];

  const low = optionalInt(draft.thresholdPct);
  const clear = optionalInt(draft.clearThresholdPct);
  const sustain = optionalInt(draft.sustainMinutes);
  const recovered = optionalInt(draft.clearSustainMinutes);
  const lowError = numberError(low, 100);
  const effectiveLow = low ?? (copy.usesHouseholdDefaults ? defaults.thresholdPct : null);
  const effectiveClear = clear ?? (copy.usesHouseholdDefaults ? defaults.clearPct : null);
  const clearError = numberError(clear, 100) ?? (
    !lowError && effectiveLow !== null && effectiveClear !== null && effectiveClear <= effectiveLow
      ? `Clear above ${effectiveLow}%. The current clear level is ${effectiveClear}%.` : undefined);
  const sustainError = numberError(sustain, 20_160);
  const recoveredError = numberError(recovered, 20_160);
  const missingTarget = (draft.scope === "entity" && !draft.haEntityRegistryId)
    || (draft.scope === "asset" && !draft.assetId);
  const invalidLevels = Boolean(sustainError || recoveredError || (copy.hasThresholds && (lowError || clearError)));
  const invalid = missingTarget || invalidLevels || choosing;
  const savedUnit = initial.assetId && !assets.some(unit => unit.value === initial.assetId)
    ? [{ value: initial.assetId, label: initial.assetLabel || "Previous equipment", hint: "No longer in use" }] : [];

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (call.pending) return;
        if (next) {
          call.reset();
          setChoosing(false);
          setDraft({ ...initial, accountId });
        }
        setOpen(next);
      }}
      size="lg"
      trigger={
        iconOnly ? (
          <IconButton
            label={triggerLabel}
            variant="ghost"
            size="sm"
            icon={<Pencil aria-hidden="true" />}
          />
        ) : (
          <Button variant="secondary" size="sm" icon={<Plus aria-hidden="true" />}>
            {triggerLabel}
          </Button>
        )
      }
      title={editing ? `Edit ${initial.name}` : "New condition rule"}
      description="Choose what to watch and when to open a task."
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            loading={call.pending}
            disabled={invalid || !draft.name.trim() || !draft.titleTemplate.trim()}
            onClick={() =>
              call.run({
                ruleId: draft.ruleId ?? null,
                expectedAccountId: draft.accountId,
                expectedUpdatedAtMs: draft.updatedAtMs,
                name: draft.name,
                kind: draft.kind,
                scope: draft.scope,
                assetId: draft.scope === "asset" && draft.assetId !== "" ? draft.assetId : null,
                haEntityRegistryId:
                  draft.scope === "entity" && draft.haEntityRegistryId !== ""
                    ? draft.haEntityRegistryId
                    : null,
                thresholdPct: copy.hasThresholds ? low : null,
                clearThresholdPct: copy.hasThresholds ? clear : null,
                sustainMinutes: sustain,
                clearSustainMinutes: recovered,
                defaultPartId: draft.defaultPartId === "" ? null : draft.defaultPartId,
                priority: draft.priority as (typeof PRIORITIES)[number],
                titleTemplate: draft.titleTemplate,
                enabled: draft.enabled,
              })
            }
          >
            {editing ? "Save" : "Create rule"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" required>
            {({ id }) => (
              <Input
                id={id}
                maxLength={200}
                value={draft.name}
                onChange={(event) => set("name", event.target.value)}
                autoFocus
              />
            )}
          </Field>
          <Field label="What it watches" required>
            {({ id }) => (
              <Select
                id={id}
                value={draft.kind}
                onValueChange={(value) => {
                  setChoosing(false);
                  setDraft(current => ({
                    ...current, kind: value as ConditionRuleKind,
                    ...(value === "low_battery" && current.kind !== value
                      ? { haEntityRegistryId: "", entityLabel: "" } : {}),
                  }));
                }}
                options={CONDITION_RULE_KINDS.map((kind) => ({
                  value: kind,
                  label: KIND_LABEL[kind],
                }))}
              />
            )}
          </Field>
          <Field
            label="Scope"
            required
            help={draft.kind === "low_battery" ? "A rule for one reading takes priority over equipment and whole-house rules." : undefined}
          >
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={draft.scope}
                onValueChange={(value) => {
                  setChoosing(false);
                  set("scope", value as RuleDraft["scope"]);
                }}
                options={[
                  { value: "all_batteries", label: "Every battery in the house" },
                  { value: "asset", label: "One piece of equipment" },
                  { value: "entity", label: "One specific entity" },
                ]}
              />
            )}
          </Field>
          {draft.scope === "asset" ? (
            <Field label="Which equipment" required error={call.fieldErrors["assetId"]?.[0]}>
              {({ id, describedBy, invalid }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  invalid={invalid}
                  value={draft.assetId === "" ? NO_TARGET : draft.assetId}
                  onValueChange={(value) => set("assetId", value === NO_TARGET ? "" : value)}
                  options={[{ value: NO_TARGET, label: "Choose equipment…" }, ...savedUnit, ...assets]}
                />
              )}
            </Field>
          ) : null}
          {draft.scope === "entity" && (
            <Field label={draft.kind === "low_battery" ? "Battery reading" : "Which entity"}
              required className="min-w-0 sm:col-span-2"
              help={draft.kind === "low_battery" ? "Only monitored battery levels are listed. A reading without linked equipment raises a link warning instead of a task." : undefined}
              error={call.fieldErrors["haEntityRegistryId"]?.[0]}>
              {({ id, describedBy }) => (
                <RuleEntityPicker key={draft.kind} id={id} describedBy={describedBy} accountId={draft.accountId}
                  onChanging={setChoosing}
                  battery={draft.kind === "low_battery"} registryId={draft.haEntityRegistryId} label={draft.entityLabel}
                  onChoose={entity => {
                    call.reset();
                    setDraft(current => ({ ...current, haEntityRegistryId: entity.registryId, entityLabel: entity.entityId }));
                  }} />
              )}
            </Field>
          )}
        </div>

        <details className="border-t border-line" key={draft.kind} open={!copy.usesHouseholdDefaults || editing}>
          <summary className="cursor-pointer py-3 text-sm font-medium">
            Levels and timing
            {invalidLevels ? <span className="ml-2 text-overdue">Check values</span>
              : copy.usesHouseholdDefaults && <span className="mt-1 block text-xs font-normal text-ink-2">
                Open at or below {effectiveLow}% for {sustain ?? defaults.sustainMinutes} min.
                Clear at or above {effectiveClear}% for {recovered ?? defaults.clearSustainMinutes} min.
              </span>}
          </summary>
          <div className="grid gap-4 sm:grid-cols-2">
          {/* “Device unavailable” has no reading to compare, so it has no levels — showing two
              percentage boxes for it invited numbers that mean nothing. */}
          {copy.hasThresholds ? (
            <>
              <Field label={copy.lowLabel} help={copy.lowHelp} error={lowError}>
                {({ id, describedBy }) => (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    inputMode="numeric"
                    placeholder={copy.usesHouseholdDefaults ? String(defaults.thresholdPct) : undefined}
                    aria-invalid={Boolean(lowError) || undefined}
                    value={draft.thresholdPct}
                    onChange={(event) => set("thresholdPct", event.target.value)}
                    trailing={<span className="text-xs text-ink-3">{copy.unit}</span>}
                  />
                )}
              </Field>
              <Field
                label={copy.clearLabel}
                help={copy.clearHelp}
                error={clearError ?? call.fieldErrors["clearThresholdPct"]?.[0]}
              >
                {({ id, describedBy, invalid }) => (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    aria-invalid={invalid || undefined}
                    inputMode="numeric"
                    placeholder={copy.usesHouseholdDefaults ? String(defaults.clearPct) : undefined}
                    value={draft.clearThresholdPct}
                    onChange={(event) => set("clearThresholdPct", event.target.value)}
                    trailing={<span className="text-xs text-ink-3">{copy.unit}</span>}
                  />
                )}
              </Field>
            </>
          ) : (
            <p className="text-xs leading-5 text-ink-3 sm:col-span-2">
              A device is either reporting or it is not, so this kind has no levels — only the two
              “for at least” times below.
            </p>
          )}
          <Field
            label="Low for at least"
            error={sustainError}
            help={
              copy.usesHouseholdDefaults
                ? "Blank uses the household default."
                : "Blank means no minimum is set."
            }
          >
            {({ id, describedBy }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                inputMode="numeric"
                placeholder={copy.usesHouseholdDefaults ? String(defaults.sustainMinutes) : undefined}
                aria-invalid={Boolean(sustainError) || undefined}
                value={draft.sustainMinutes}
                onChange={(event) => set("sustainMinutes", event.target.value)}
                trailing={<span className="text-xs text-ink-3">minutes</span>}
              />
            )}
          </Field>
          <Field
            label="Recovered for at least"
            error={recoveredError}
            help={
              copy.usesHouseholdDefaults
                ? "Blank uses the household default."
                : "Blank means no minimum is set."
            }
          >
            {({ id, describedBy }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                inputMode="numeric"
                placeholder={copy.usesHouseholdDefaults ? String(defaults.clearSustainMinutes) : undefined}
                aria-invalid={Boolean(recoveredError) || undefined}
                value={draft.clearSustainMinutes}
                onChange={(event) => set("clearSustainMinutes", event.target.value)}
                trailing={<span className="text-xs text-ink-3">minutes</span>}
              />
            )}
          </Field>
          {evaluatedYet(draft.kind) ? null : (
            <p className="flex items-start gap-1.5 text-xs leading-5 text-stale sm:col-span-2">
              <span aria-hidden="true">&#9888;</span>
              <span>
                Only low-battery rules are matched against readings today. A rule of this kind is
                saved and listed, but nothing opens a task from it yet.
              </span>
            </p>
          )}
          </div>
        </details>

        <details className="border-t border-line" open={editing}>
          <summary className="cursor-pointer py-3 text-sm font-medium">
            Task and supply
            <span className="mt-1 block text-xs font-normal text-ink-2 [overflow-wrap:anywhere]">
              {draft.titleTemplate.trim() || "Enter a task title"} · {draft.priority} priority
              {draft.defaultPartId && ` · ${parts.find(part => part.value === draft.defaultPartId)?.label ?? "Saved part"}`}
            </span>
          </summary>
          <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Task title"
            required
            help="{{asset}} is replaced with the name of the equipment."
          >
            {({ id, describedBy }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                maxLength={200}
                value={draft.titleTemplate}
                onChange={(event) => set("titleTemplate", event.target.value)}
              />
            )}
          </Field>
          <Field label="Priority">
            {({ id }) => (
              <Select
                id={id}
                value={draft.priority}
                onValueChange={(value) => set("priority", value)}
                options={PRIORITIES.map((priority) => ({ value: priority, label: priority }))}
              />
            )}
          </Field>
          <Field
            label="Part to use"
            className="sm:col-span-2"
            help="Only used when the equipment itself declares no battery. Its own declaration always wins."
          >
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={draft.defaultPartId === "" ? NO_TARGET : draft.defaultPartId}
                onValueChange={(value) => set("defaultPartId", value === NO_TARGET ? "" : value)}
                options={[{ value: NO_TARGET, label: "None" }, ...parts]}
              />
            )}
          </Field>
          </div>
        </details>

        <Switch
          checked={draft.enabled}
          onCheckedChange={(checked) => set("enabled", checked)}
          label="This rule is on"
          hint="Switching it off closes its open episodes and stops watching. Tasks it already opened stay open."
        />

        {call.error === null ? null : (
          <p role="alert" className="text-sm font-medium text-overdue">
            {call.error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function ToggleRule({ rule, accountId }: { rule: RuleView; accountId: string }) {
  const { id: ruleId, enabled, name } = rule;
  const router = useRouter();
  const call = useAction(setConditionRuleEnabled, { messages: ruleErrors, onSuccess: () => router.refresh() });
  return (
    <Switch
      checked={enabled}
      disabled={call.pending}
      onCheckedChange={(checked) => call.run({
        ruleId, enabled: checked, expectedAccountId: accountId, expectedUpdatedAtMs: rule.updatedAtMs,
      })}
      ariaLabel={enabled ? `Switch off ${name}` : `Switch on ${name}`}
    />
  );
}

function DeleteRule({ rule, accountId }: { rule: RuleView; accountId: string }) {
  const router = useRouter();
  const [review, setReview] = useState<{ rule: RuleView; accountId: string } | null>(null);
  const name = (review?.rule ?? rule).name;
  const call = useAction(deleteConditionRule, {
    messages: ruleErrors,
    successTitle: "Rule deleted",
    onSuccess: () => {
      setReview(null);
      router.refresh();
    },
  });

  return (
    <Dialog
      open={Boolean(review)}
      onOpenChange={next => {
        if (call.pending) return;
        if (next) call.reset();
        setReview(next ? { rule, accountId } : null);
      }}
      trigger={
        <IconButton
          label={`Delete ${name}`}
          variant="ghost"
          size="sm"
          icon={<Trash2 aria-hidden="true" />}
        />
      }
      title={`Delete ${name}?`}
      description="You can turn off rules with task history to keep their records."
      footer={
        <>
          <Button variant="ghost" onClick={() => setReview(null)} disabled={call.pending}>
            Cancel
          </Button>
          <Button variant="danger" loading={call.pending} onClick={() => review && call.run({
            ruleId: review.rule.id, expectedAccountId: review.accountId, expectedUpdatedAtMs: review.rule.updatedAtMs,
          })}>
            Delete it
          </Button>
        </>
      }
    >
      <p className="text-sm leading-6 text-ink-2">
        This permanently removes the rule for {review?.rule.entityId ?? review?.rule.assetName ?? "the selected scope"}.
      </p>
      {call.error === null ? null : (
        <p role="alert" className="mt-3 text-sm font-medium text-overdue">
          {call.error}
        </p>
      )}
    </Dialog>
  );
}

interface HouseholdDefaults {
  thresholdPct: number;
  clearPct: number;
  sustainMinutes: number;
  clearSustainMinutes: number;
}

/**
 * One sentence describing what this specific rule watches.
 *
 * Branching on `kind` is the whole point: the previous single sentence claimed every rule was a
 * battery percentage rule and filled its blanks with the household *battery* defaults, so an
 * `unavailable_device` rule read as "Below 15 %, clears above 30 %" — three false statements in a
 * row about a rule that has no levels at all.
 */
function ruleSummary(rule: RuleView, defaults: HouseholdDefaults): string {
  const kind = rule.kind as ConditionRuleKind;
  const copy = KIND_COPY[kind] ?? KIND_COPY.low_battery;
  if (kind === "low_battery") {
    const allDefaults = rule.thresholdPct === null && rule.clearThresholdPct === null &&
      rule.sustainMinutes === null && rule.clearSustainMinutes === null;
    const value = (setting: number | null, fallback: number, unit: string) =>
      `${setting ?? fallback}${unit}${setting === null && !allDefaults ? " (default)" : ""}`;
    const low = value(rule.thresholdPct, defaults.thresholdPct, "%");
    const clear = value(rule.clearThresholdPct, defaults.clearPct, "%");
    const sustain = value(rule.sustainMinutes, defaults.sustainMinutes, " min");
    const recovery = value(rule.clearSustainMinutes, defaults.clearSustainMinutes, " min");
    return `${allDefaults ? "Household defaults · " : ""}At or below ${low} for ${sustain}. Clears at or above ${clear} for ${recovery}.`;
  }
  const minutes = (value: number | null) => value === null ? "no minimum" : `${value} min`;
  const sustain = minutes(rule.sustainMinutes);
  const clearSustain = minutes(rule.clearSustainMinutes);

  if (kind === "unavailable_device") {
    return `Opens when it stops reporting for ${sustain}, clears once it reports again for ${clearSustain}.`;
  }

  const level = (value: number | null) => value === null ? "no level set" : `${value} ${copy.unit}`.trim();
  const low = level(rule.thresholdPct);
  const clear = level(rule.clearThresholdPct);
  const direction = kind === "threshold_above" ? "Above" : "Below";
  return `${direction} ${low} for ${sustain}, clears at ${clear} for ${clearSustain}.`;
}

function optionalInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function numberError(value: number | null, max: number): string | undefined {
  if (value !== null && (!Number.isInteger(value) || value < 0 || value > max)) {
    return `Enter a whole number from 0 to ${max}.`;
  }
}
