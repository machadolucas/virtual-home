"use client";
/**
 * Creating and editing a maintenance plan.
 *
 * One page rather than a step-by-step wizard: every answer affects the schedule preview, and a
 * wizard would hide the preview behind a "next" button. The sections are ordered the way the
 * question is actually asked — what, where, how often, when did it last happen, who, and what does
 * it need.
 *
 * The **initial setup** section is the one that must not be got wrong. Everything it offers writes
 * a *schedule anchor*; none of it writes a completion. "Sometime in spring 2024" produces an
 * immediately-overdue first task and an empty history, which is the truth (§2.4).
 */
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import type { ProcedureStart, PublishedVersion } from "@/server/queries/maintenance/procedureStart";
import type { RepeatWork } from "@/server/queries/maintenance/repeatWork";
import { changedTaskInstructions, ProcedureStartDetails } from "./ProcedureStartDetails";
import { NEW_PROPERTY_TARGET } from "@/domain/wholeProperty";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { SCHEDULE_TITLE_LIMIT, useScheduleExcerpt, type SelectedScheduleText } from "./ScheduleExcerpt";
import { repeatInTitle, type ExcerptInterval } from "./excerptInterval";
import { titleTargetMatcher } from "./titleTarget";
import { ScheduleFileLink } from "./ScheduleFileLink";
import type { PageInstructions, ScheduleFileStart } from "@/server/queries/maintenance/planFile";
import { PageInstructionChoices, refreshPageInstructions } from "./PageInstructionChoices";
import { PlanSupplyCreator, type WorkSupply } from "./PlanSupplyCreator";
import { ProviderPicker } from "@/features/providers/ProviderPicker";
import { installationDateLabel } from "@/features/assets/installationDate";
import { exactInstallationDay, type StoredInstallationDate } from "@/domain/installationDate";
import { addDaysLocal, isValidLocalDate } from "@/domain/time";
import { startNowAnchor, describeRule, type RecurrenceRule } from "@/domain/recurrence";
import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { getURLFromRedirectError } from "next/dist/client/components/redirect";
import Link from "next/link";
import { ChevronDown, Save, Trash2 } from "lucide-react";
import {
  Button,
  Checkbox,
  Dialog,
  Field,
  Input,
  Panel,
  RadioGroup,
  Select,
  SheetClose,
  Textarea,
} from "@/ui";
import type { Priority } from "@/db/schema/maintenance";
import {
  cancelPlanAction,
  createPlanAndOpen,
  seedPlan,
  updatePlan,
} from "@/server/actions/maintenance/plans";
import { messageFor, useAction, type ActionFailure } from "./useAction";
import { planEditConflict, type PlanFields } from "./planEditReview";
import { ScheduleDates, SchedulePicker } from "./SchedulePicker";
import { SupplyAmounts, validAmounts, type SupplyLine, type SupplyOption } from "./SupplyAmounts";
import { supplyAmounts, supplyUnits } from "./materialDraft";
import { formatQuantity } from "@/features/inventory/units";
import type { EquipmentSupply } from "@/server/queries/maintenance/equipmentSupplies";
import { EquipmentMaterialChoices } from "./EquipmentMaterialChoices";
import {
  DEFAULT_SCHEDULE_FORM,
  FILE_SCHEDULE_FORM,
  SEED_EXPLANATIONS,
  describeInterval,
  explanationFor,
  formStateFromRule,
  toRecurrenceRule,
  type ScheduleFormState,
  type SeedExplanationKind,
} from "./schedule";

export interface PickerOption {
  value: string;
  label: string;
  hint?: string;
}

export type PlanFormMaterial = SupplyLine;

export interface PlanFormValues {
  target: string;
  title: string;
  description: string;
  procedureId: string;
  schedule: ScheduleFormState;
  assignmentMode: "user" | "shared";
  assigneeUserId: string;
  priority: Priority;
  estimatedMinutes: string;
  requiresProfessional: boolean;
  defaultProviderId: string;
  materials: PlanFormMaterial[];
  status: "active" | "paused";
}

export interface PlanFormProps {
  accountId: string;
  mode: "create" | "edit";
  taskEntry?: boolean;
  repeatStart?: RepeatWork;
  procedureStart?: ProcedureStart & { fromEquipmentId?: string };
  fileStart?: ScheduleFileStart & { fromEquipmentId?: string; expectedAccountId: string };
  unavailableTarget?: "equipment" | "system";
  planId?: string;
  savedTargetName?: string;
  savedRule?: RecurrenceRule;
  initial?: Partial<PlanFormValues>;
  targets: readonly (PickerOption & Partial<StoredInstallationDate> & { wholeProperty?: true })[];
  procedures: readonly (PickerOption & { published?: PublishedVersion | null })[];
  parts: readonly SupplyOption[];
  providers: readonly PickerOption[];
  members: readonly { id: string; name: string }[];
  today: string;
  /** The plan's current anchor, for the preview. Ignored while creating. */
  anchorDate: string | null;
  openFirstDueDate?: string;
  /** Show the starting-point section on create and when an existing plan still needs setup. */
  askSetup: boolean;
  canCancel?: boolean;
  setupOnly?: boolean;
  visible?: boolean;
  onSaved?: () => void;
  onDiscard?: () => void;
}

const NO_PROCEDURE = "__none__";
const NO_PROVIDER = "__none__";

type TargetChoice = {
  value: string;
  inferredId?: string;
  /** An earlier automatic choice lost its evidence. Never silently move that draft to a different unit. */
  reviewIds?: string[];
};

function linkedChoice(ids: string[] | undefined, targets: readonly PickerOption[], origin?: string): TargetChoice {
  // Only the unit that opened the document or instructions can carry over.
  // Even a single remaining link might be a different unit after an edit.
  if (origin) {
    return ids?.includes(origin) && targets.some(option => option.value === `asset:${origin}`)
      ? { value: `asset:${origin}`, inferredId: origin }
      : { value: "", reviewIds: ids ?? [] };
  }
  const id = ids?.length === 1 ? ids[0] : undefined;
  const value = `asset:${id}`;
  return id && targets.some(option => option.value === value) ? { value, inferredId: id } : { value: "" };
}

function targetReview(failure: ActionFailure | null) {
  if (failure?.error !== "plan_target_changed" && failure?.error !== "plan_target_unavailable") return null;
  const details = failure.details;
  if (!details || typeof details !== "object" || !("currentTarget" in details) || typeof details.currentTarget !== "string") return null;
  return {
    value: details.currentTarget,
    label: "currentLabel" in details && typeof details.currentLabel === "string" ? details.currentLabel : "Saved target",
    hint: "currentHint" in details && typeof details.currentHint === "string" ? details.currentHint : undefined,
    unavailable: "unavailableTarget" in details && typeof details.unavailableTarget === "string" ? details.unavailableTarget : null,
  };
}

const PRIORITY_OPTIONS: { value: Priority; label: string; hint?: string }[] = [
  { value: "low", label: "Low" },
  { value: "normal", label: "Normal" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];

export function PlanForm({
  accountId,
  mode,
  taskEntry = false,
  repeatStart,
  procedureStart,
  fileStart,
  unavailableTarget,
  planId,
  savedTargetName,
  savedRule,
  initial,
  targets,
  procedures,
  parts,
  providers,
  members,
  today,
  anchorDate,
  openFirstDueDate,
  askSetup,
  canCancel = false,
  setupOnly = false,
  visible = true,
  onSaved,
  onDiscard,
}: PlanFormProps) {
  const router = useRouter();

  const optionsId = useId();
  const formScope = useRef<HTMLFormElement>(null);
  const revealTargetConflict = useCallback((element: HTMLDivElement | null) => {
    if (element && visible && element.getClientRects().length) {
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "center" });
    }
  }, [visible]);
  const creating = mode === "create";
  const compactPlan = creating && !taskEntry;
  const [previousWork] = useState(repeatStart);
  const reviewVersions = Boolean(previousWork || procedureStart);
  const compactStartingPoints = compactPlan || setupOnly;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [seedOptionsOpen, setSeedOptionsOpen] = useState(false);
  const showOptions = !taskEntry || optionsOpen;
  const [choice, setChoice] = useState<TargetChoice>(() => {
    if (!creating || initial?.target || unavailableTarget) return { value: initial?.target ?? "" };
    if (fileStart) return linkedChoice(fileStart.linkedEquipmentIds, targets, fileStart.fromEquipmentId);
    const instructions = procedureStart && procedureStart.opened.id === procedureStart.current?.id
      ? procedureStart.opened : null;
    return instructions ? linkedChoice(instructions.linkedEquipmentIds, targets, procedureStart?.fromEquipmentId) : { value: "" };
  });
  const chosenTarget = choice.value;
  const [unavailableTargets, setUnavailableTargets] = useState<string[]>([]);
  const eligibleTargets = unavailableTargets.length ? targets.filter(option => !unavailableTargets.includes(option.value)) : targets;
  const selectedTarget = eligibleTargets.find(option => option.value === chosenTarget ||
    (chosenTarget === NEW_PROPERTY_TARGET && option.wholeProperty));
  // A parked setup must submit the exact target and rule it showed when it opened.
  const [openedSetup] = useState(() => setupOnly && initial?.target && savedRule ? {
    target: initial.target, rule: savedRule, name: savedTargetName ?? selectedTarget?.label,
    hint: selectedTarget?.hint,
  } : null);
  const target = creating && !selectedTarget ? "" : chosenTarget;
  const [savedTarget, setSavedTarget] = useState<PickerOption & { reviewed: boolean }>(() => ({
    value: initial?.target ?? "",
    label: savedTargetName ?? selectedTarget?.label ?? "Saved target",
    reviewed: false,
  }));
  const targetOptions = !creating && chosenTarget === savedTarget.value && !selectedTarget
    ? [...targets, { ...savedTarget, disabled: true }]
    : eligibleTargets;
  const [title, setTitle] = useState(initial?.title ?? "");
  const titleTouched = useRef(false);
  const [suggestedTitle, setSuggestedTitle] = useState<string | null>(null);
  const [suggestedInterval, setSuggestedInterval] = useState<ExcerptInterval | null>(null);
  const [proposedReminder, setProposedReminder] = useState<{ text: string; interval: ExcerptInterval } | null>(null);
  const frequencyTouched = useRef(false);
  const excerpt = useScheduleExcerpt();
  const active = useRecordActivity();
  const [description, setDescription] = useState(initial?.description ?? "");
  const [procedureId, setProcedureId] = useState(initial?.procedureId ?? NO_PROCEDURE);
  const [pageInstructions, setPageInstructions] = useState(fileStart?.instructions ?? []);
  const [pageChoice, setPageChoice] = useState<PageInstructions | null>(null);
  const [instructionVersion, setInstructionVersion] = useState(procedureStart?.opened ?? null);
  const [latestKnownVersion, setLatestKnownVersion] = useState(procedureStart?.current ?? null);
  const [schedule, setSchedule] = useState<ScheduleFormState>(
    initial?.schedule ?? (taskEntry ? { ...DEFAULT_SCHEDULE_FORM, kind: "one_off" }
      : fileStart ? FILE_SCHEDULE_FORM : DEFAULT_SCHEDULE_FORM),
  );
  const [assignmentMode, setAssignmentMode] = useState<"user" | "shared">(
    initial?.assignmentMode ?? "shared",
  );
  const [assigneeUserId, setAssigneeUserId] = useState(
    initial?.assigneeUserId ?? members[0]?.id ?? "",
  );
  const [priority, setPriority] = useState<Priority>(initial?.priority ?? "normal");
  const [estimatedMinutes, setEstimatedMinutes] = useState(initial?.estimatedMinutes ?? "");
  const [requiresProfessional, setRequiresProfessional] = useState(
    initial?.requiresProfessional ?? false,
  );
  const [defaultProviderId, setDefaultProviderId] = useState(
    initial?.defaultProviderId ?? NO_PROVIDER,
  );
  const [materials, setMaterials] = useState<PlanFormMaterial[]>(initial?.materials ?? []);
  const [expectedMaterials] = useState(() => supplyAmounts(initial?.materials ?? []));
  const [editorAccount] = useState(accountId);
  const [definedSupplies, setDefinedSupplies] = useState<SupplyOption[]>([]);
  // Keep the new definition selectable before a refreshed catalog reaches this parked form.
  const availableParts = [...parts, ...definedSupplies.filter(added => !parts.some(saved => saved.value === added.value))];
  function addDefinedSupply(supply: WorkSupply, qtyMilli: number) {
    if (formScope.current) markEditorDirty(formScope.current);
    const trackingMode = supply.unit === "pcs" ? "discrete" : "measured";
    setDefinedSupplies(previous => previous.some(option => option.value === supply.value)
      ? previous : [...previous, { ...supply, trackingMode, isKit: false }]);
    setMaterials(previous => previous.some(line => line.partId === supply.value) ? previous : [...previous, {
      partId: supply.value, partName: supply.label, qtyMilli, isRequired: true,
      expectedUnit: { unit: supply.unit, isKit: false, trackingMode },
    }]);
  }
  const [status, setStatus] = useState<"active" | "paused">(initial?.status ?? "active");

  const [chosenSeed, setSeedKind] = useState<SeedExplanationKind | undefined>();
  const completionInterval = schedule.kind === "interval_from_completion";
  const seedKind = chosenSeed === "first_due_date" && !completionInterval ? undefined : chosenSeed;
  const oneOffDateEdited = useRef(false);
  const [startingDates, setStartingDates] = useState<Partial<Record<SeedExplanationKind, string>>>({});
  const [dueDate, setDueDate] = useState(taskEntry ? today : "");
  const once = schedule.kind === "one_off";
  const quickOnce = taskEntry && once;
  const [pickedFrequency, setPickedFrequency] = useState(false);
  const [titleRepeat, setTitleRepeat] = useState<{
    original: string; short: string; before: ScheduleFormState;
  } | null>(null);
  const repeatOffer = creating && !fileStart && !procedureStart && !titleRepeat && !pickedFrequency &&
    (once || completionInterval) && !chosenSeed ? repeatInTitle(title) : null;
  const quickRepeat = taskEntry && !!titleRepeat && !optionsOpen && completionInterval && seedKind === "first_due_date";
  // A deadline and the date of previous work are separate answers.
  const seedDate = once ? dueDate : seedKind ? startingDates[seedKind] ?? "" : "";
  function setSeedDate(value: string) {
    if (once) {
      oneOffDateEdited.current = true;
      setDueDate(value);
    }
    else if (seedKind) setStartingDates((dates) => ({ ...dates, [seedKind]: value }));
  }
  const [seedNote, setSeedNote] = useState("");

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");

  const ruleResult = toRecurrenceRule(schedule);
  const [expectedFields, setExpectedFields] = useState<PlanFields | null>(() => {
    if (creating || setupOnly) return null;
    const rule = savedRule ?? (ruleResult.ok ? ruleResult.rule : null);
    if (!rule || rule.kind === "condition") return null;
    return {
      title, description: description.trim() || null, procedureId: procedureId === NO_PROCEDURE ? null : procedureId,
      scheduleFormKind: rule.kind, rule, assignmentMode, assigneeUserId: assignmentMode === "user" ? assigneeUserId : null,
      priority, estimatedMinutes: estimatedMinutes.trim() ? Number(estimatedMinutes) : null, requiresProfessional,
      defaultProviderId: defaultProviderId === NO_PROVIDER ? null : defaultProviderId, status,
    };
  });
  const matchFields = fileStart && ruleResult.ok
    ? JSON.stringify([fileStart.fileId, fileStart.page, target, title.trim(), ruleResult.rule]) : "";
  const [existingSchedule, setExistingSchedule] = useState<{
    fields: string; planId: string; paused: boolean; review: string;
  } | null>(null);
  type Submission = { input: unknown; openTask: boolean };
  const [unconfirmed, setUnconfirmed] = useState<Submission | null>(null);
  const submitting = useRef(false);
  const savedWork = useRef<`/tasks/${string}` | `/plans/${string}` | null>(null);
  const create = useAction(async (submission: Submission) => {
    try {
      const result = await createPlanAndOpen(submission.input, submission.openTask);
      if (fileStart) {
        const match = result.details;
        if (result.error === "task_instructions_changed" && pageChoice) {
          setPageInstructions(options => refreshPageInstructions(options, pageChoice, match));
        }
        if (result.error === "plan_file_duplicate" && match && typeof match === "object" &&
            "planId" in match && typeof match.planId === "string" && "paused" in match && typeof match.paused === "boolean" &&
            "review" in match && typeof match.review === "string") {
          setExistingSchedule({ fields: matchFields, planId: match.planId, paused: match.paused, review: match.review });
        }
      }
      // An expired session or a different account cannot tell us whether the first write committed.
      if (result.error === "internal") setUnconfirmed(submission);
      else if (!["unauthorized", "plan_file_account_changed", "plan_linked_account_changed"].includes(result.error)) {
        setUnconfirmed(null);
        if (taskEntry && result.error !== "plan_work_request_conflict") setOptionsOpen(true);
      }
      if (result.error === "equipment_unavailable" || result.error === "plan_target_unavailable") {
        setUnavailableTargets(previous => previous.includes(target) ? previous : [...previous, target]);
      }
      if (result.error === "plan_linked_equipment_changed" && choice.inferredId) {
        const details = result.details;
        const ids = details && typeof details === "object" && "linkedEquipmentIds" in details ? details.linkedEquipmentIds : null;
        const reviewIds = Array.isArray(ids) && ids.every((id): id is string => typeof id === "string") ? ids : [];
        setChoice(current => current === choice ? { value: "", reviewIds } : current);
        if (reviewIds.some(id => !targets.some(option => option.value === `asset:${id}`))) router.refresh();
      }
      return result;
    } catch (error) {
      if (isRedirectError(error) && "handled" in error) {
        const path = new URL(getURLFromRedirectError(error), window.location.origin).pathname;
        const match = /^\/(plans|tasks)\/([^/]+)$/.exec(path);
        if (!match) throw error;
        savedWork.current = match[1] === "tasks" ? `/tasks/${match[2]}` : `/plans/${match[2]}`;
        setUnconfirmed(null);
        return { ok: true as const, data: true };
      }
      setUnconfirmed(submission);
      throw error;
    }
  }, {
    refresh: false,
    inlineErrors: true,
    reviewFailure: failure => failure.error === "plan_target_unavailable",
  });
  const [unconfirmedEdit, setUnconfirmedEdit] = useState<Record<string, unknown> | null>(null);
  const update = useAction(async (input: Record<string, unknown>) => {
    try {
      const result = await updatePlan(input);
      if (!result.ok && result.error === "internal") setUnconfirmedEdit(input);
      else if (result.ok || !["unauthorized", "plan_material_account_changed"].includes(result.error)) {
        setUnconfirmedEdit(null);
      }
      return result;
    } catch (error) {
      setUnconfirmedEdit(input);
      throw error;
    }
  }, { inlineErrors: true });
  const review = targetReview(update.failure);
  const seed = useAction(seedPlan, { success: "Starting point recorded. No completion was logged.", onDone: onSaved, inlineErrors: setupOnly });
  const setupError = setupOnly ? seed.failure?.error : null;
  const startConflict = setupError === "plan_start_changed" ? "This plan is no longer waiting for a starting point. Open the saved plan to see its current schedule."
    : setupError === "plan_start_context_changed" ? "The target or schedule changed. Review the saved plan before choosing a starting point."
    : setupError === "plan_start_target_inactive" ? "The saved target is no longer active. Edit the plan and choose an active target before setting a starting point."
    : null;
  const cancel = useAction(cancelPlanAction, { refresh: false });

  const installation = { installedOn: selectedTarget?.installedOn ?? null, installedOnPrecision: selectedTarget?.installedOnPrecision ?? null };
  const installDate = exactInstallationDay(installation);
  const knownInstallation = installation.installedOn && isValidLocalDate(installation.installedOn) && installation.installedOnPrecision !== "unknown"
    ? installationDateLabel(installation) : null;
  const dateRequired = once || seedNeedsDate(seedKind);
  const usingBaselineDate = !once && (seedKind === "baseline_exact" || seedKind === "baseline_approx");
  const dateError = seedDate !== "" && !isValidLocalDate(seedDate) ? "Enter a valid calendar date."
    : usingBaselineDate && seedDate > today ? "Choose today or an earlier date for previous work."
      : undefined;
  const missingInstallDate = !once && seedKind === "install_date" && !installDate;
  const seedReady = (once || seedKind !== undefined) &&
    (!dateRequired || seedDate !== "" && !dateError) && !missingInstallDate;
  let previewAnchor = anchorDate;
  if (askSetup && !once) {
    if (seedKind === "start_now" && ruleResult.ok) previewAnchor = startNowAnchor(ruleResult.rule, today);
    else if (seedKind === "install_date") previewAnchor = installDate;
    else previewAnchor = seedNeedsDate(seedKind) && !dateError ? seedDate || null : null;
  }
  let firstDuePreview = completionInterval ? openFirstDueDate : undefined;
  if (askSetup) firstDuePreview = seedKind === "first_due_date" && !dateError ? seedDate || undefined : undefined;
  const reportedVersion = changedTaskInstructions(create.failure, instructionVersion);
  const latestVersion = reportedVersion === undefined ? latestKnownVersion : reportedVersion;
  const pageOptions = pageInstructions
    .filter(option => !option.sourceAssetId || target === `asset:${option.sourceAssetId}`)
    .sort((a, b) => Number(Boolean(b.sourceAssetId)) - Number(Boolean(a.sourceAssetId)));
  const pageVersionChanged = Boolean(pageChoice && !pageInstructions.some(option => option.id === pageChoice.id));
  const wrongPageTarget = Boolean(pageChoice?.sourceAssetId && target !== `asset:${pageChoice.sourceAssetId}`);
  const wrongEquipment = Boolean(previousWork && procedureStart?.sourceEquipment &&
    procedureId === procedureStart.procedureId && target !== `asset:${procedureStart.sourceEquipment.id}`);
  const reviewInstructions = pageVersionChanged || wrongPageTarget || wrongEquipment || Boolean(reviewVersions && procedureId !== NO_PROCEDURE &&
    (!instructionVersion || latestVersion?.id !== instructionVersion.id));
  const citedEquipment = choice.reviewIds ?? fileStart?.linkedEquipmentIds ??
    (creating && procedureStart && !reviewInstructions ? instructionVersion?.linkedEquipmentIds : undefined);
  const linkedValues = new Set(citedEquipment?.map(id => `asset:${id}`));
  const linkedTargets = citedEquipment ? eligibleTargets.filter(option => linkedValues.has(option.value)) : [];
  const fileSuggestion = !target && linkedTargets.length === 1 ? linkedTargets[0] : undefined;
  const quickTarget = creating && !previousWork && !chosenTarget && !initial?.target && !unavailableTarget &&
    !fileStart && !procedureStart && !choice.reviewIds && !unavailableTargets.length;
  const matchTitle = useMemo(() => quickTarget ? titleTargetMatcher(targets) : null, [quickTarget, targets]);
  const singleSuggestion = fileSuggestion ?? matchTitle?.(title);
  const property = taskEntry && quickTarget && !singleSuggestion ? targets.find(option => option.wholeProperty) : undefined;
  const fileHint = fileStart ? "Linked to this file" : "Shares a file with these instructions";
  const orderedTargetOptions = linkedTargets.length ? [
    ...linkedTargets.map(option => ({ ...option, hint: [fileHint, option.hint].filter(Boolean).join(" · ") })),
    ...targetOptions.filter(option => !linkedValues.has(option.value)),
  ] : targetOptions;
  let targetHelp = selectedTarget?.hint || (creating ? undefined : "Choose the equipment, system or place this plan is for.");
  if (choice.inferredId && target) {
    const reason = fileStart?.fromEquipmentId || procedureStart?.fromEquipmentId
      ? "Selected from equipment" : fileStart ? "Selected from this file"
      : "Selected from the files cited in these instructions";
    targetHelp = [reason, selectedTarget?.hint].filter(Boolean).join(" · ");
  } else if (!target && (unavailableTarget || chosenTarget)) {
    let subject = "This target";
    if (chosenTarget.startsWith("system:") || (!chosenTarget && unavailableTarget === "system")) {
      subject = "This system";
    } else if (procedureStart?.sourceEquipment && (!chosenTarget || chosenTarget === `asset:${procedureStart.sourceEquipment.id}`)) {
      subject = procedureStart.sourceEquipment.name;
    } else if (!chosenTarget || chosenTarget.startsWith("asset:")) {
      subject = "This equipment";
    }
    targetHelp = `${subject} is unavailable for new work. Choose another target.`;
  } else if (!target && linkedTargets.length > 1) {
    targetHelp = fileStart ? `${linkedTargets.length} units are linked to this file. They appear first in the list.`
      : `${linkedTargets.length} units share a file with these instructions. They appear first in the list.`;
  } else if (target.startsWith("system:")) {
    targetHelp = [selectedTarget?.hint, "Each task covers the whole system."].filter(Boolean).join(" · ");
  }
  function chooseVersion(version: PublishedVersion | null) {
    setInstructionVersion(version);
    setLatestKnownVersion(version);
    if (previousWork) {
      // Repeating a task retains its reviewed target independently of file associations.
      create.clearFailure();
      return;
    }
    if (choice.reviewIds) {
      setChoice({ value: "", reviewIds: version?.linkedEquipmentIds ?? [] });
    } else if (choice.inferredId || (!choice.value && !unavailableTarget)) {
      const next = linkedChoice(version?.linkedEquipmentIds, eligibleTargets, version ? procedureStart?.fromEquipmentId : undefined);
      setChoice(choice.inferredId && next.value !== choice.value
        ? { value: "", reviewIds: version?.linkedEquipmentIds ?? [] } : next);
    }
    create.clearFailure();
  }
  function chooseInstructions(value: string) {
    setProcedureId(value);
    if (fileStart) {
      setPageChoice(pageOptions.find(option => option.procedureId === value) ?? null);
      if (create.failure?.error === "task_instructions_changed") create.clearFailure();
    }
    if (!reviewVersions) return;
    chooseVersion(procedures.find(option => option.value === value)?.published ?? null);
  }
  const reviewMaterials = materials.filter(line => line.pickedFor && line.pickedFor.target !== target && line.pickedFor.reviewedTarget !== target);
  const usesEquipmentSupply = materials.some(line => line.pickedFor);
  const expectedMaterialUnits = supplyUnits(materials);
  const amountsReady = materials.length <= 50 && validAmounts(materials);
  const [supplyRevision, setSupplyRevision] = useState(0);
  function addEquipmentSupply(supply: EquipmentSupply) {
    if (!selectedTarget) return;
    if (formScope.current) markEditorDirty(formScope.current);
    const label = [selectedTarget.label, selectedTarget.hint].filter(Boolean).join(" · ");
    setMaterials(previous => previous.some(line => line.partId === supply.partId) ? previous : [...previous, {
      partId: supply.partId, qtyMilli: supply.qtyMilli, isRequired: true,
      expectedUnit: { unit: supply.unit, isKit: supply.isKit, trackingMode: supply.trackingMode },
      pickedFor: { target, label, name: supply.name, unit: supply.unit, isKit: supply.isKit },
    }]);
  }

  const seedOptions = SEED_EXPLANATIONS.filter((entry) =>
    (entry.kind !== "first_due_date" || completionInterval) &&
    (entry.kind !== "ask_later" || !setupOnly) &&
    (!compactStartingPoints || seedOptionsOpen || entry.kind === seedKind ||
      entry.kind === "start_now" || entry.kind === "baseline_exact" || entry.kind === "first_due_date" || entry.kind === "ask_later"),
  );

  function seedPayload() {
    if (schedule.kind === "one_off") return { kind: "user_chosen" as const, date: seedDate };
    if (!seedKind) throw new Error("Choose a schedule starting point");
    return {
      kind: seedKind,
      date: seedKind === "install_date" ? installDate ?? undefined : seedNeedsDate(seedKind) ? seedDate : undefined,
      note: seedKind === "baseline_approx" ? seedNote.trim() || undefined : undefined,
    };
  }

  function planPayload() {
    if (!ruleResult.ok) throw new Error("unreachable: guarded by canSave");
    return {
      target,
      title: title.trim(),
      description: description.trim() === "" ? null : description.trim(),
      procedureId: procedureId === NO_PROCEDURE ? null : procedureId,
      scheduleFormKind: schedule.kind,
      rule: ruleResult.rule,
      assignmentMode,
      assigneeUserId: assignmentMode === "user" ? assigneeUserId : null,
      priority,
      estimatedMinutes: estimatedMinutes.trim() === "" ? null : Number(estimatedMinutes),
      requiresProfessional,
      defaultProviderId: defaultProviderId === NO_PROVIDER ? null : defaultProviderId,
      materials: supplyAmounts(materials),
      status,
    };
  }

  const changed = update.failure?.error === "plan_fields_changed"
    ? planEditConflict(update.failure.details, { procedures, providers, members }, ruleResult.ok ? planPayload() : null) : null;
  const canSave = (creating || expectedFields !== null) && !changed && amountsReady && !reviewMaterials.length &&
    !review && !reviewInstructions && target !== "" && title.trim() !== "" && ruleResult.ok && (!creating || seedReady);
  const duplicate = create.failure?.error === "plan_file_duplicate" && existingSchedule?.fields === matchFields
    ? existingSchedule : null;
  async function save(reviewedDuplicate?: string): Promise<void> {
    if (alreadySaved || (duplicate && !reviewedDuplicate)) return;
    if (!canSave && !unconfirmed && !unconfirmedEdit) return;
    if (creating) {
      if (submitting.current) return;
      if (savedWork.current) { router.push(savedWork.current); return; }
      submitting.current = true;
      try {
        // A prefilled task can be submitted without any edit events. Keep its confirmation
        // key when parked until the original request is acknowledged.
        if (formScope.current) markEditorDirty(formScope.current);
        if (unconfirmed) { await create.run(unconfirmed); return; }
        const input = {
          plan: planPayload(),
          expectedAccountId: fileStart ? undefined : editorAccount,
          expectedLinkedEquipmentId: choice.inferredId,
          instructionOriginId: choice.inferredId ? procedureStart?.fromEquipmentId : undefined,
          expectedMaterialUnits: expectedMaterialUnits.length ? expectedMaterialUnits : undefined,
          seed: seedPayload(),
          expectedEquipmentStatus: target.startsWith("asset:") ? "installed" : undefined,
          expectedProcedureVersionId: reviewVersions && procedureId !== NO_PROCEDURE ? instructionVersion?.id : pageChoice?.id,
          ...(previousWork ? { repeatWork: { completionId: previousWork.completionId, review: previousWork.review } } : {}),
          ...(fileStart ? { sourceFile: { id: fileStart.fileId, page: fileStart.page,
            expectedAccountId: fileStart.expectedAccountId, requestId: create.requestKey, reviewedDuplicate,
            fromEquipmentId: choice.inferredId ? fileStart.fromEquipmentId : undefined } } : { workRequestId: create.requestKey }),
        };
        await create.run({ input, openTask: quickOnce });
      } finally { submitting.current = false; }
      return;
    }
    if (planId === undefined || submitting.current) return;
    submitting.current = true;
    try {
      if (formScope.current) markEditorDirty(formScope.current);
      const result = await update.run(unconfirmedEdit ?? {
        planId, plan: planPayload(), expectedTarget: savedTarget.value, targetReviewed: savedTarget.reviewed || usesEquipmentSupply,
        expectedAccountId: editorAccount, expectedFields, expectedMaterials,
        expectedMaterialUnits: expectedMaterialUnits.length ? expectedMaterialUnits : undefined,
        editRequestId: update.requestKey,
      });
      if (result !== null) onSaved?.();
    } finally { submitting.current = false; }
  }

  const failure = create.failure ?? update.failure ?? seed.failure ?? cancel.failure;
  const materialFailure = failure?.error === "plan_material_unit_changed" && failure.details && typeof failure.details === "object" &&
    "partId" in failure.details && typeof failure.details.partId === "string" ? failure.details : null;
  const pending = create.pending || update.pending;
  const excerptLocked = pending || Boolean(unconfirmed) || create.failure?.error === "plan_file_request_conflict" ||
    create.failure?.error === "plan_file_account_changed" || create.failure?.error === "unauthorized";
  function applyExcerptTitle(words: string) {
    setTitle(words);
    titleTouched.current = true;
    setSuggestedTitle(null);
    if (formScope.current) markEditorDirty(formScope.current);
  }
  function toggleTitleRepeat() {
    if (titleRepeat) {
      // Keep later edits to the title and first deadline when undoing the repeat.
      if (title === titleRepeat.short) applyExcerptTitle(titleRepeat.original);
      setSchedule(titleRepeat.before);
      if (taskEntry) {
        setDueDate(seedDate);
        setSeedKind(undefined);
      }
      setTitleRepeat(null);
    } else if (repeatOffer) {
      setTitleRepeat({ original: title, short: repeatOffer.text, before: schedule });
      applyExcerptTitle(repeatOffer.text);
      setSchedule({ ...schedule, kind: "interval_from_completion", ...repeatOffer.interval });
      if (taskEntry) {
        setSeedKind("first_due_date");
        setStartingDates(dates => ({ ...dates, first_due_date: dueDate }));
      }
    }
  }
  function editSchedule(next: ScheduleFormState) {
    setPickedFrequency(true);
    setTitleRepeat(null);
    if (taskEntry && once && next.kind === "interval_from_completion" && chosenSeed === undefined &&
        oneOffDateEdited.current && isValidLocalDate(dueDate)) {
      setSeedKind("first_due_date");
      setStartingDates(dates => ({ ...dates, first_due_date: dueDate }));
    }
    if (fileStart) {
      setProposedReminder(null);
      frequencyTouched.current = true;
      setSuggestedInterval(null);
      if (formScope.current) markEditorDirty(formScope.current);
    }
    setSchedule(next);
  }
  function applyReminder(words: string, interval: ExcerptInterval) {
    applyExcerptTitle(words);
    editSchedule({ ...schedule, ...interval });
  }
  const receiveExcerpt = useEffectEvent(({ text: words, interval, reminder }: SelectedScheduleText) => {
    if (submitting.current || savedWork.current || excerptLocked) return;
    setProposedReminder(null);
    if (reminder && interval && schedule.kind === "interval_from_completion") {
      setSuggestedTitle(null);
      setSuggestedInterval(null);
      if (!title && !titleTouched.current && !frequencyTouched.current && schedule.every === null) {
        applyReminder(words, interval);
      } else if (title !== words || schedule.every !== interval.every || schedule.unit !== interval.unit) {
        setProposedReminder({ text: words, interval });
      }
      return;
    }
    if (!frequencyTouched.current && schedule.kind === "interval_from_completion" && schedule.every === null) {
      setSuggestedInterval(interval);
    }
    if (title === words) { setSuggestedTitle(null); return; }
    if (title || titleTouched.current) setSuggestedTitle(words);
    else applyExcerptTitle(words);
  });
  const excerptAccount = fileStart?.expectedAccountId;
  const excerptFile = fileStart?.fileId;
  const excerptPage = fileStart?.page;
  useEffect(() => {
    if (!active || !excerpt || !excerptFile || !excerptAccount || excerptPage === undefined) return;
    // A parked form mounts before its sheet becomes active. Only the exact visible destination may claim the handoff.
    const frame = requestAnimationFrame(() => {
      const selection = excerpt.take({ accountId: excerptAccount, fileId: excerptFile, page: excerptPage },
        location.pathname + location.search);
      if (selection) receiveExcerpt(selection);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, excerpt, excerptAccount, excerptFile, excerptPage]);
  const conflictDetails = create.failure?.error === "plan_file_request_conflict" || create.failure?.error === "plan_work_request_conflict" ||
    create.failure?.error === "plan_repeat_duplicate"
    ? create.failure.details : null;
  const alreadySaved = conflictDetails && typeof conflictDetails === "object" && "planId" in conflictDetails &&
    typeof conflictDetails.planId === "string" ? conflictDetails.planId : null;
  const savedTask = conflictDetails && typeof conflictDetails === "object" && "taskId" in conflictDetails &&
    typeof conflictDetails.taskId === "string" ? conflictDetails.taskId : null;
  const waitingPlan = conflictDetails && typeof conflictDetails === "object" && "waitingPlanId" in conflictDetails &&
    typeof conflictDetails.waitingPlanId === "string" ? conflictDetails.waitingPlanId : null;
  const locked = pending || Boolean(unconfirmed || unconfirmedEdit);

  function resolveFields(useSaved: boolean) {
    if (!changed || !expectedFields) return;
    const { values } = changed;
    setExpectedFields({ ...expectedFields, ...values });
    if (useSaved) {
      if (values.title !== undefined) setTitle(values.title);
      if (values.description !== undefined) setDescription(values.description ?? "");
      if (values.procedureId !== undefined) setProcedureId(values.procedureId ?? NO_PROCEDURE);
      if (values.rule) editSchedule(formStateFromRule(values.rule));
      if (values.assignmentMode) {
        setAssignmentMode(values.assignmentMode);
        setAssigneeUserId(values.assigneeUserId ?? members[0]?.id ?? "");
      }
      if (values.priority) setPriority(values.priority);
      if (values.estimatedMinutes !== undefined) setEstimatedMinutes(values.estimatedMinutes?.toString() ?? "");
      if (values.requiresProfessional !== undefined) {
        setRequiresProfessional(values.requiresProfessional);
        setDefaultProviderId(values.defaultProviderId ?? NO_PROVIDER);
      }
      if (values.status) setStatus(values.status);
    }
    update.clearFailure();
    requestAnimationFrame(() => formScope.current?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus());
  }

  function chooseTarget(value: string) {
    if (create.failure?.error === "equipment_unavailable" || create.failure?.error === "plan_target_unavailable" ||
        create.failure?.error === "plan_linked_equipment_changed" || create.failure?.error === "whole_property_unavailable") create.clearFailure();
    if (review) {
      setSavedTarget({ value: review.value, label: review.label, hint: review.hint, reviewed: true });
      update.clearFailure();
    }
    setChoice({ value });
  }

  function applyTarget(value: string) {
    if (formScope.current) markEditorDirty(formScope.current);
    chooseTarget(value);
    document.getElementById(`${optionsId}-target`)?.focus();
  }

  const dateField = (
    <Field
      label={once ? "Due date" : seedKind === "first_due_date" ? "First task due on" : seedKind === "baseline_approx" ? "Approximate date" : compactStartingPoints && seedKind === "baseline_exact" ? "Last done on" : "Date"}
      required
      error={dateError}
      help={
        schedule.kind !== "one_off" && seedKind === "baseline_approx"
          ? "Pick roughly the middle of the period you mean, and say what you meant in the note below."
          : undefined
      }
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          type="date"
          value={seedDate}
          max={usingBaselineDate ? today : undefined}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(event) => setSeedDate(event.target.value)}
        />
      )}
    </Field>
  );
  const scopeLabel = assignmentMode === "shared"
    ? "Shared with the household"
    : members.find(member => member.id === assigneeUserId)?.name;
  let disabledHint: string | undefined;
  if (!amountsReady) disabledHint = "Check the amounts under What it needs.";
  else if (reviewMaterials.length && target) disabledHint = "Review supplies for the changed target.";
  else if (creating && !canSave) {
    if (eligibleTargets.length === 0) disabledHint = "Add equipment or a room before creating work.";
    else if (!target) disabledHint = "Choose equipment, system or place.";
    else if (reviewInstructions) disabledHint = taskEntry ? "Review the task instructions before creating work." : "Review the instructions before creating the plan.";
    else if (!title.trim()) disabledHint = "Enter what needs doing.";
    else if (dateError) disabledHint = dateError;
    else if (once) disabledHint = "Choose a due date.";
    else if (!ruleResult.ok) disabledHint = "Review the schedule.";
    else if (missingInstallDate) disabledHint = "Choose another starting point or equipment with a recorded installation day.";
    else if (seedKind === "first_due_date" && dateRequired) disabledHint = "Choose when the first task is due.";
    else if (seedKind !== undefined && dateRequired) disabledHint = "Enter the starting date.";
    else disabledHint = "Choose a starting point for the schedule.";
  }
  const seedCanSubmit = !startConflict && (!setupOnly || !!openedSetup) && seedReady && (once || seedKind !== "ask_later");
  function submitPlan(event: FormEvent) {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    if (setupOnly) {
      if (planId && openedSetup && seedCanSubmit && !seed.pending) {
        void seed.run({ planId, seed: seedPayload(), expectedStart: { target: openedSetup.target, rule: openedSetup.rule }, idempotencyKey: seed.requestKey });
      }
    } else if (!pending) {
      void save();
    }
  }

  const notesFields = (
    <div className="space-y-4">
      <Field label="Notes" help="Anything worth knowing that is not a step in a procedure.">
        {({ id, describedBy }) => (
          <Textarea
            id={id}
            rows={2}
            value={description}
            aria-describedby={describedBy}
            onChange={(event) => setDescription(event.target.value)}
          />
        )}
      </Field>

      <Field
        label="Instructions"
        help="Each task keeps the procedure version it started with, so later edits never change work already in progress."
      >
        {({ id, describedBy }) => (
          <Select
            id={id}
            describedBy={describedBy}
            value={procedureId}
            onValueChange={chooseInstructions}
            options={[
              { value: NO_PROCEDURE, label: "No procedure" },
              ...procedures.filter(option => !reviewVersions || option.published).map((option) => ({
                value: option.value,
                label: option.label,
                hint: option.hint,
              })),
            ]}
          />
        )}
      </Field>
    </div>
  );
  const optionalPanels = (
    <>
      <Panel title="Who and how urgent">
        <div className="flex flex-col gap-4">
          <Field label="Assigned to" required>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={assignmentMode === "shared" ? "shared" : `user:${assigneeUserId}`}
                onValueChange={(value) => {
                  if (value === "shared") {
                    setAssignmentMode("shared");
                  } else {
                    setAssignmentMode("user");
                    setAssigneeUserId(value.slice(5));
                  }
                }}
                options={[
                  { value: "shared", label: "Shared", hint: "All active members are reminded." },
                  ...members.map((member) => ({
                    value: `user:${member.id}`,
                    label: member.name,
                  })),
                ]}
              />
            )}
          </Field>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Priority">
              {({ id, describedBy }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  value={priority}
                  onValueChange={(value) => setPriority(value as Priority)}
                  options={PRIORITY_OPTIONS}
                />
              )}
            </Field>
            <Field label="Roughly how long" help="Minutes. Shown on the task so it can be slotted in.">
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  type="number"
                  min={1}
                  step={5}
                  inputMode="numeric"
                  value={estimatedMinutes}
                  aria-describedby={describedBy}
                  onChange={(event) => setEstimatedMinutes(event.target.value)}
                />
              )}
            </Field>
          </div>

          <Checkbox
            checked={requiresProfessional}
            onCheckedChange={(value) => setRequiresProfessional(value === true)}
            label="This normally needs a professional"
            hint="Puts “Book a professional” forward on the task. It does not stop you doing it yourself, and booking one still is not a completion."
          />

          {requiresProfessional ? (
            <Field label="Usual provider">
              {({ id, describedBy }) => (
                <ProviderPicker id={id} describedBy={describedBy} value={defaultProviderId} onValueChange={setDefaultProviderId} options={providers} emptyValue={NO_PROVIDER} emptyLabel="No default" />
              )}
            </Field>
          ) : null}

          {!compactPlan && (
            <Field
              label="Status"
              help="A paused plan keeps its history and its schedule but generates no new tasks."
            >
              {({ id, describedBy }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  value={status}
                  onValueChange={(value) => setStatus(value as "active" | "paused")}
                  options={[
                    { value: "active", label: "Active" },
                    { value: "paused", label: "Paused" },
                  ]}
                />
              )}
            </Field>
          )}
        </div>
      </Panel>

      <Panel
        title="What it needs"
        actions={materials.length < 50 && <PlanSupplyCreator accountId={editorAccount} visible={active && visible} onAdded={addDefinedSupply} />}
        subtitle={procedureId === NO_PROCEDURE
          ? "Choose supplies for this work. You can adjust what was actually used at completion."
          : "Instructions also supply materials. For an item listed in both, the amount you choose here applies."}
      >
        {!creating && <p className="mb-2 text-xs text-ink-2">Changes apply to open tasks on this plan.</p>}
        {materials.length < 50 && active && visible && (compactPlan ? detailsOpen : showOptions) && selectedTarget?.value.startsWith("asset:") && (
          <EquipmentMaterialChoices key={accountId + ":" + selectedTarget.value + ":" + supplyRevision} accountId={accountId}
            assetId={selectedTarget.value.slice(6)} name={selectedTarget.label}
            added={new Set(materials.map(line => line.partId))} onAdd={addEquipmentSupply} />
        )}
        <SupplyAmounts limit={50} parts={availableParts} materials={materials} onChange={(next) => {
          if (formScope.current) markEditorDirty(formScope.current);
          setMaterials(next);
        }} />
      </Panel>
    </>
  );

  return (
    <form ref={formScope} data-unsaved className="flex flex-col gap-5" noValidate onSubmit={submitPlan}>
      {openedSetup && <p className="text-sm text-ink-2">
        {openedSetup.name}{openedSetup.hint && ` · ${openedSetup.hint}`} · {describeRule(openedSetup.rule)}
      </p>}
      {fileStart && <ScheduleFileLink {...fileStart} />}
      {previousWork && (
        <p className="text-sm text-ink-2">
          Starting fresh from a{" "}
          <Link href={`/history/completions/${encodeURIComponent(previousWork.completionId)}`} scroll={false} prefetch={false}
            className="font-medium text-accent-text underline">work receipt</Link>.
          {previousWork.omittedInstructions && procedureId === NO_PROCEDURE &&
            " The original instructions are no longer current. Choose new instructions under Repeat or add details."}
          {previousWork.openTaskId && !savedTask && (
            <Link href={`/tasks/${encodeURIComponent(previousWork.openTaskId)}`} scroll={false} prefetch={false}
              className="block py-2 font-medium text-accent-text underline">Open matching task</Link>
          )}
        </p>
      )}
      <fieldset className="contents" disabled={locked || Boolean(alreadySaved)}
        inert={locked || Boolean(alreadySaved)}>
      {!setupOnly && <Panel title={taskEntry ? undefined : "What and where"}
        className={taskEntry ? "max-sm:overflow-visible max-sm:border-0 max-sm:bg-transparent max-sm:shadow-none" : undefined}
        bodyClassName={taskEntry ? "max-sm:p-0" : undefined}>
        <div className={taskEntry ? "flex flex-col gap-3 sm:gap-4" : "flex flex-col gap-4"}>
          <Field
            label="What needs doing"
            required
            help={taskEntry || compactPlan ? undefined : "How it should read on Today. “Replace the ventilation filters”, not “Maintenance”."}
          >
            {({ id, describedBy }) => (
              <Input
                id={id}
                value={title}
                data-record-initial-focus={creating && taskEntry && !title ? "" : undefined}
                className={taskEntry ? "min-h-11 text-base md:min-h-9 md:text-sm" : undefined}
                placeholder={creating ? taskEntry ? "Check filters every 3 months" : "Replace the ventilation filters" : undefined}
                aria-describedby={describedBy}
                maxLength={fileStart ? SCHEDULE_TITLE_LIMIT : undefined}
                onChange={(event) => { titleTouched.current = true; setTitle(event.target.value); }}
              />
            )}
          </Field>
          {(repeatOffer || titleRepeat) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button size="sm" className="min-h-11 md:min-h-8" variant="secondary" disabled={pending} onClick={toggleTitleRepeat}>
                {repeatOffer ? `Repeat every ${describeInterval(repeatOffer.interval.every, repeatOffer.interval.unit)}` : taskEntry ? "Undo repeat" : "Undo interval"}
              </Button>
              <span role="status" className="text-sm text-ink-2 max-sm:text-xs">
                {titleRepeat && schedule.every
                  ? `Repeats ${describeInterval(schedule.every, schedule.unit)} after each completion.`
                  : taskEntry ? "Keep the due date. Repeat after completion." : "Use this interval after each completion."}
              </span>
            </div>
          )}
          {proposedReminder && <div role="group" aria-label="Suggested reminder" className="space-y-2 rounded-md border border-line p-3">
            <p className="text-sm">This page already has a draft. Use the new task and interval?</p>
            <p className="break-words font-medium">{proposedReminder.text} · {describeInterval(proposedReminder.interval.every, proposedReminder.interval.unit)} after each completion</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => applyReminder(proposedReminder.text, proposedReminder.interval)}>Use task and interval</Button>
              <Button size="sm" variant="ghost" onClick={() => setProposedReminder(null)}>Keep my draft</Button>
            </div>
          </div>}
          {suggestedTitle && <div role="group" aria-label="Selected text for the schedule title" className="space-y-2 rounded-md border border-line p-3">
            <p className="text-sm">Selected text from the file</p>
            <p className="break-words font-medium">{suggestedTitle}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => applyExcerptTitle(suggestedTitle)}>Replace title with selected text</Button>
              <Button size="sm" variant="ghost" onClick={() => setSuggestedTitle(null)}>Keep my title</Button>
            </div>
          </div>}


          {choice.reviewIds && <div ref={revealTargetConflict} role="alert" tabIndex={-1}
            className="rounded-md border border-line bg-surface-2 p-3 text-sm">
            The linked equipment changed. Choose where this work applies. Your other entries are kept.
          </div>}
          <Field
            label={fileStart ? "Where the work applies" : "What it is attached to"}
            id={`${optionsId}-target`}
            className="min-w-0 [overflow-wrap:anywhere]"
            required
            help={targetHelp}
          >
            {({ id, describedBy }) =>
              targetOptions.length === 0 && !taskEntry ? (
                <p id={describedBy} className="text-sm text-ink-3">
                  Nothing to attach to yet. Equipment and rooms come from the house model and the
                  equipment pages.
                </p>
              ) : (
                <Select
                  id={id}
                  describedBy={describedBy}
                  value={selectedTarget?.value ?? target}
                  required
                  disabled={eligibleTargets.length === 0}
                  placeholder={eligibleTargets.length === 0 ? "No equipment, systems or rooms yet" : "Choose equipment, system or place"}
                  onValueChange={chooseTarget}
                  options={review?.unavailable ? orderedTargetOptions.map(option =>
                    option.value === review.unavailable ? { ...option, disabled: true } : option) : orderedTargetOptions}
                />
              )
            }
          </Field>

          {reviewMaterials.length > 0 && (
            <section aria-label="Review supplies for the changed target" className="space-y-2 rounded-md border border-line p-3 text-sm">
              <p>Which supplies should stay for <strong>{selectedTarget?.label ?? "the new target"}</strong>?</p>
              <ul className="space-y-2">{reviewMaterials.map(line => {
                const from = line.pickedFor!;
                return <li key={line.partId} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 break-words">{from.name} · {formatQuantity(line.qtyMilli, from.unit, from.isKit)}
                    <span className="block text-xs text-ink-2">Chosen for {from.label}</span></span>
                  <Button size="sm" className="min-h-11 md:min-h-8" disabled={!selectedTarget} aria-label={`Keep ${from.name} for ${selectedTarget?.label ?? "the new target"}`} onClick={() => {
                    if (formScope.current) markEditorDirty(formScope.current);
                    setMaterials(rows => rows.map(row => row.partId === line.partId && row.pickedFor
                      ? { ...row, pickedFor: { ...row.pickedFor, reviewedTarget: target } } : row));
                  }}>Keep</Button>
                  <Button size="sm" variant="ghost" className="min-h-11 md:min-h-8" aria-label={`Remove ${from.name} from this work`} onClick={() => {
                    if (formScope.current) markEditorDirty(formScope.current);
                    setMaterials(rows => rows.filter(row => row.partId !== line.partId));
                  }}>Remove</Button>
                </li>;
              })}</ul>
            </section>
          )}
          {property && (
            <Button size="sm" variant="ghost" className="-mt-2 min-h-11 self-start px-1 text-accent-text md:min-h-8"
              disabled={pending} onClick={() => applyTarget(property.value)}>
              {property.label}
            </Button>
          )}
          {singleSuggestion && (
            <div className="-mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <Button size="sm" className="!h-auto min-h-11 max-w-full py-1 text-left md:min-h-8"
                disabled={pending} aria-describedby={`${optionsId}-suggestion`}
                onClick={() => applyTarget(singleSuggestion.value)}>
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">Use {singleSuggestion.label}</span>
              </Button>
              <span id={`${optionsId}-suggestion`} className="min-w-0 text-xs text-ink-3 [overflow-wrap:anywhere]">
                {[fileSuggestion ? fileHint : singleSuggestion.value.startsWith("asset:") && "Equipment", singleSuggestion.hint].filter(Boolean).join(" · ")}
              </span>
            </div>
          )}
          {fileStart && (procedureId === NO_PROCEDURE || pageChoice) && (
            <PageInstructionChoices options={pageOptions} chosen={pageChoice} changed={pageVersionChanged}
              wrongTarget={wrongPageTarget} revealConflict={revealTargetConflict}
              choose={option => {
                if (formScope.current) markEditorDirty(formScope.current);
                chooseInstructions(option?.procedureId ?? NO_PROCEDURE);
                if (option && !title && !titleTouched.current) applyExcerptTitle(option.title);
              }}
            />
          )}
          {reviewVersions && (instructionVersion ? (
            <ProcedureStartDetails procedureId={procedureId}
              fromEquipmentId={procedureStart?.fromEquipmentId}
              taskEntry={taskEntry}
              sourceEquipment={procedureId === procedureStart?.procedureId ? procedureStart.sourceEquipment?.name : undefined}
              title={procedures.find(option => option.value === procedureId)?.label ?? procedureStart?.title ?? "Previous instructions"}
              expected={instructionVersion} latest={latestVersion}
              onChooseLatest={version => {
                if (formScope.current) markEditorDirty(formScope.current);
                chooseVersion(version);
              }}
              remove={() => {
                if (formScope.current) markEditorDirty(formScope.current);
                chooseInstructions(NO_PROCEDURE);
              }}
            />
          ) : !previousWork && <p className="text-sm text-ink-2">No instructions attached.</p>)}
          {previousWork && instructionVersion && instructionVersion.id === latestVersion?.id && (
            <div className="flex flex-wrap items-center gap-x-2 text-sm">
              {wrongEquipment && <p role="status">These instructions are for a different unit.</p>}
              <Button variant="ghost" size="sm" onClick={() => {
                if (formScope.current) markEditorDirty(formScope.current);
                chooseInstructions(NO_PROCEDURE);
              }}>Remove instructions</Button>
            </div>
          )}
          {(quickOnce || quickRepeat) && (
            <div className="flex flex-wrap items-end gap-x-3 gap-y-1">
              <div className="min-w-40 flex-1">{dateField}</div>
              <div role="group" aria-label="Quick deadlines" className="flex flex-wrap items-center gap-1">
                {([["Today", 0], ["Tomorrow", 1], ["In a week", 7]] as const).map(([label, days]) => {
                  const date = addDaysLocal(today, days);
                  return (
                    <Button key={days} size="sm" className="min-h-11 px-2! md:min-h-9"
                      variant={seedDate === date ? "secondary" : "ghost"} aria-pressed={seedDate === date}
                      disabled={pending} onClick={() => {
                        if (formScope.current) markEditorDirty(formScope.current);
                        setSeedDate(date);
                      }}>
                      {label}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}
          {taskEntry && (
            <>
              <p className="text-sm text-ink-2 max-sm:text-xs">
                {quickOnce ? "One-time task" : quickRepeat ? "Repeating task" : explanationFor(schedule.kind).label} · {scopeLabel} · {priority} priority
              </p>
              <Button
                variant="secondary"
                aria-expanded={optionsOpen}
                aria-controls={`${optionsId}-notes ${optionsId}`}
                onClick={() => setOptionsOpen(!optionsOpen)}
                iconTrailing={<ChevronDown aria-hidden="true" className={optionsOpen ? "size-4 rotate-180" : "size-4"} />}
              >
                {quickRepeat ? "Adjust repeat or add details" : "Repeat or add details"}
              </Button>
            </>
          )}
          {!compactPlan && <div id={`${optionsId}-notes`} hidden={!showOptions}>{notesFields}</div>}
        </div>
      </Panel>}

      <div id={optionsId} hidden={!showOptions} className="space-y-5">
        {!setupOnly && <Panel title={compactPlan ? "Schedule" : "How often"}>
          {showOptions && visible && <SchedulePicker
            value={schedule}
            onChange={editSchedule}
            intervalSuggestion={fileStart && !excerptLocked ? suggestedInterval : null}
            anchorDate={firstDuePreview ? null : previewAnchor}
            firstDueDate={firstDuePreview}
            showPreview={!askSetup || previewAnchor !== null}
            compactChoices={compactPlan}
            recurringOnly={Boolean(fileStart)}
          />}
          {compactPlan && !once && seedKind === undefined && ruleResult.ok && (
            <p className="mt-3 text-sm text-ink-2">Choose a starting point below to preview the dates.</p>
          )}
        </Panel>}

        {askSetup && !quickOnce && !quickRepeat ? (
          <Panel
            title={once ? "Due date" : "Schedule starting point"}
            subtitle={
              schedule.kind === "one_off"
                ? "Create one task for this date. Completing or skipping it will not create another task."
                : mode === "create"
                ? schedule.kind === "fixed_interval"
                  ? "Choose when to begin generating tasks. The date that sets the interval pattern is in Schedule."
                  : "This sets the schedule. Record completed work from the task in Today."
                : "Set a starting point to activate the plan and generate its first task. This only sets the schedule."
            }
          >
            <fieldset disabled={seed.pending} className="flex min-w-0 flex-col gap-4">
              {!once && (
                <>
                  <div id={`${optionsId}-seed-choices`}>
                    <RadioGroup
                      name={`${optionsId}-seed`}
                      ariaLabel="Starting point"
                      value={seedKind ?? ""}
                      onValueChange={(value) => {
                        if (value === "first_due_date" && taskEntry && oneOffDateEdited.current && startingDates.first_due_date === undefined) {
                          setStartingDates(dates => ({ ...dates, first_due_date: dueDate }));
                        }
                        if (titleRepeat) {
                          setTitleRepeat(null);
                          setPickedFrequency(true);
                        }
                        setSeedKind(value as SeedExplanationKind);
                        if (seed.failure?.error === "no_install_date" || seed.failure?.error === "install_date_changed") seed.clearFailure();
                        if (create.failure?.error === "no_install_date" || create.failure?.error === "install_date_changed") create.clearFailure();
                      }}
                      options={seedOptions.map((entry) => ({
                        value: entry.kind,
                        label: entry.kind === "install_date" && knownInstallation ? `${entry.label} (${knownInstallation})`
                          : compactStartingPoints && entry.kind === "start_now" ? "Start today"
                          : compactStartingPoints && entry.kind === "baseline_exact" ? "Use the last-done date"
                            : entry.label,
                        disabled: entry.kind === "install_date" && !installDate,
                        hint: entry.kind === "install_date" && !installDate
                          ? "Choose a starting point with a known day, such as Start today."
                          : compactStartingPoints && entry.kind === "start_now" ? "Start the schedule today, without recording completed work."
                            : compactStartingPoints && entry.kind === "baseline_exact" ? "Use a previous date you know."
                              : entry.plain,
                      }))}
                    />
                  </div>
                  {compactStartingPoints && (
                    <Button
                      variant="ghost"
                      className="self-start"
                      aria-expanded={seedOptionsOpen}
                      aria-controls={`${optionsId}-seed-choices`}
                      iconTrailing={<ChevronDown aria-hidden="true" className={seedOptionsOpen ? "rotate-180" : undefined} />}
                      onClick={() => setSeedOptionsOpen(!seedOptionsOpen)}
                    >
                      More starting points
                    </Button>
                  )}
                </>
              )}
              {dateRequired ? (
                dateField
              ) : null}
              {setupOnly && visible && firstDuePreview && (
                <ScheduleDates ruleResult={ruleResult} anchorDate={null} firstDueDate={firstDuePreview} />
              )}
              {schedule.kind !== "one_off" && seedKind === "baseline_approx" ? (
                <Field label="In your words" help="Kept with the anchor, so nobody has to guess later.">
                  {({ id }) => (
                    <Input
                      id={id}
                      value={seedNote}
                      placeholder="Sometime in spring 2024"
                      onChange={(event) => setSeedNote(event.target.value)}
                    />
                  )}
                </Field>
              ) : null}
              {schedule.kind !== "one_off" && seedKind === "ask_later" ? (
                <p className="rounded-md border border-line bg-surface-2 px-3 py-2 text-sm text-ink-2">
                  {mode === "create"
                    ? "The plan will be saved but paused, with no task generated. It will appear on Today under “Plans waiting for a starting point”."
                    : "That is where this plan already is: paused, with no task generated, listed on Today under “Plans waiting for a starting point”. Pick one of the answers above to get it running."}
                </p>
              ) : null}
              {setupOnly && planId ? (
                <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
                  <Button variant="primary" loading={seed.pending} type="submit" disabled={!seedCanSubmit}>
                    {once ? "Set the due date" : "Set the starting point"}
                  </Button>
                  <Button variant="ghost" disabled={seed.pending} onClick={onDiscard}>Discard changes</Button>
                </div>
              ) : null}
            </fieldset>
          </Panel>
        ) : null}

        {!setupOnly && !compactPlan && optionalPanels}
      </div>

      {compactPlan && (
        <details onToggle={event => setDetailsOpen(event.currentTarget.open)} className="rounded-lg border border-line bg-surface">
          <summary className="cursor-pointer rounded-lg px-4 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2">
            More plan details
            <span className="ms-2 font-normal text-ink-3">{scopeLabel} · {priority} priority</span>
          </summary>
          <div className="space-y-4 border-t border-line px-3 py-3">
            <Panel title="Notes and instructions">{notesFields}</Panel>
            {optionalPanels}
          </div>
        </details>
      )}

      </fieldset>
      {changed ? (
        <div role="alert" ref={revealTargetConflict} tabIndex={-1} className="space-y-2 rounded-md border border-line bg-surface-2 px-3 py-3 text-sm text-ink">
          <p>This plan changed while you were editing.</p>
          <dl className="space-y-2">
            {changed.rows.map(row => (
              <div key={row.label}>
                <dt className="font-medium">{row.label}</dt>
                <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]"><span className="text-ink-2">Saved · </span>{row.value}</dd>
                {row.mine !== undefined && <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]"><span className="text-ink-2">Yours · </span>{row.mine}</dd>}
              </div>
            ))}
          </dl>
          <p>Choose which to keep, then save. Your other edits will stay.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={() => resolveFields(true)}>Use saved values</Button>
            <Button type="button" variant="secondary" onClick={() => resolveFields(false)}>Keep my values</Button>
          </div>
        </div>
      ) : review ? (
        <div role="alert" ref={revealTargetConflict} tabIndex={-1} className="space-y-2 rounded-md border border-line bg-surface-2 px-3 py-3 text-sm text-ink">
          <p>{update.failure?.error === "plan_target_changed"
            ? "The plan’s target changed while you were editing."
            : "Your selected target is no longer available for this plan."}</p>
          <p>Current target: <strong>{review.label}</strong>{review.hint && ` · ${review.hint}`}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => chooseTarget(review.value)}>Keep {review.label}</Button>
            {target !== review.value && target !== review.unavailable && selectedTarget && (
              <Button variant="secondary" onClick={() => chooseTarget(target)}>Use {selectedTarget.label}</Button>
            )}
            {targets.length > 0 && <Button variant="ghost" onClick={() => document.getElementById(`${optionsId}-target`)?.focus()}>Choose another target</Button>}
          </div>
        </div>
      ) : startConflict ? (
        <div role="alert" className="space-y-2 rounded-md border border-line bg-surface-2 px-3 py-3 text-sm text-ink">
          <p>{startConflict}</p>
          <Button variant="secondary" onClick={() => {
            if (formScope.current) clearEditorDirty(formScope.current);
            onSaved?.();
            router.refresh();
          }}>Discard my starting point and view the saved plan</Button>
        </div>
      ) : materialFailure ? (
        <div role="alert" className="space-y-2 rounded-md border border-line p-3 text-sm">
          <p>{"name" in materialFailure && typeof materialFailure.name === "string" ? materialFailure.name : "This supply"} {
            "currentUnit" in materialFailure && typeof materialFailure.currentUnit === "string"
              ? `is now measured in ${"isKit" in materialFailure && materialFailure.isKit ? "kits" : materialFailure.currentUnit}. Review its quantity before adding it again.`
              : "is no longer available. Remove it to continue."}</p>
          <Button size="sm" onClick={() => {
            if (formScope.current) markEditorDirty(formScope.current);
            setMaterials(rows => rows.filter(row => row.partId !== materialFailure.partId));
            setSupplyRevision(value => value + 1);
            if (creating) create.clearFailure(); else update.clearFailure();
            router.refresh();
          }}>Remove this supply from the draft</Button>
        </div>
      ) : duplicate ? (
        <div ref={revealTargetConflict} role="alert" tabIndex={-1}
          className="space-y-2 rounded-md border border-line bg-surface-2 p-3 text-sm [overflow-wrap:anywhere]">
          <p className="font-medium">A matching schedule already exists</p>
          <p>{selectedTarget?.label} already has {duplicate.paused ? "a paused" : "an active"} schedule
            with this title and repeat interval from the same {fileStart?.page ? "page" : "file"}. No new reminder was added.</p>
          <div className="flex flex-wrap items-center gap-3">
            <Link href={`/plans/${encodeURIComponent(duplicate.planId)}`}
              className="inline-flex min-h-11 items-center font-medium text-accent-text underline" scroll={false}>Open existing schedule</Link>
            <Button type="button" size="sm" variant="secondary" disabled={!canSave || pending}
              onClick={() => void save(duplicate.review)}>Create another schedule</Button>
          </div>
        </div>
      ) : failure !== null && failure.error !== "plan_file_duplicate" && failure.error !== "task_instructions_changed" && failure.error !== "plan_linked_equipment_changed" ? (
        <div ref={revealTargetConflict} role="alert" tabIndex={-1} className="rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2 text-sm text-overdue">
          {savedTask && failure.error === "plan_repeat_duplicate" ? <>A task with this name and target is already open. <Link className="text-accent-text underline" scroll={false} href={`/tasks/${encodeURIComponent(savedTask)}`}>Open matching task</Link></>
            : waitingPlan ? <>A matching schedule is waiting for a starting point. <Link className="text-accent-text underline" scroll={false} href={`/plans/${encodeURIComponent(waitingPlan)}`}>Open matching schedule</Link></>
            : failure.error === "plan_repeat_changed" ? "The receipt, target or matching work changed. Cancel this draft and reopen the receipt to start again."
            : failure.error === "plan_repeat_instructions_target" ? "Choose instructions for this unit or remove the attached instructions."
            : savedTask ? <>This draft already created a task with different details. <Link className="text-accent-text underline" scroll={false} href={`/tasks/${encodeURIComponent(savedTask)}`}>Open the saved task</Link></>
            : alreadySaved ? <>This draft already created a schedule with different details. <Link className="text-accent-text underline" scroll={false} href={`/plans/${encodeURIComponent(alreadySaved)}`}>Open the saved schedule</Link></>
            : unconfirmed && ["unauthorized", "plan_linked_account_changed", "plan_file_account_changed"].includes(failure.error)
              ? "Sign-in changed. Check Maintenance plans under the original account before creating this work again."
            : failure.error === "unauthorized" ? messageFor(failure)
            : failure.error === "plan_edit_request_conflict" ? "These changes were already confirmed with different details. Reopen the plan before editing again."
            : failure.error === "schedule_changed" || failure.error === "plan_fields_changed" ? "The saved plan has changed. Reopen it to review the current details."
            : unconfirmedEdit && failure.error === "plan_material_account_changed" ? "Return to the account that opened this plan to confirm your changes."
            : unconfirmedEdit ? "The save was not confirmed. Check the original changes below."
            : failure.error === "plan_linked_account_changed" ? "Sign back into the account that opened this work."
            : failure.error === "plan_target_unavailable" ? "Choose another target. Your other entries are kept."
            : fileStart && failure.error === "plan_file_unavailable" ? "The source file is no longer available. Your draft is kept."
            : fileStart && failure.error === "plan_file_page_unavailable" ? "This page is unavailable. Open the source file to review its pages."
            : fileStart && failure.error === "plan_file_account_changed" ? "Sign back into the account that opened this schedule before saving it."
            : unconfirmed ? "The save was not confirmed. Check it below without creating a duplicate."
            : messageFor(failure)}
        </div>
      ) : null}

      {!setupOnly && <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center gap-2 border-t border-line bg-paper/95 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <Button
          variant="primary"
          size="lg"
          loading={pending}
          disabled={Boolean(alreadySaved || duplicate) || (!unconfirmedEdit && !unconfirmed && !canSave)}
          aria-describedby={disabledHint ? `${optionsId}-hint` : undefined}
          icon={<Save aria-hidden="true" />}
          type="submit"
        >
          {unconfirmedEdit ? "Confirm original changes" : unconfirmed ? (unconfirmed.openTask ? "Confirm original task" : "Confirm original schedule") : quickOnce ? "Create task" : quickRepeat ? "Create repeating task" : fileStart ? "Create schedule" : mode === "create" ? "Create the plan" : "Save changes"}
        </Button>
        {creating ? (
          <SheetClose asChild>
            <Button data-discard-editor variant="ghost" size="lg" disabled={locked}>Cancel</Button>
          </SheetClose>
        ) : (
          <Button variant="ghost" size="lg" disabled={locked} onClick={onDiscard}>Discard changes</Button>
        )}
        {disabledHint && <span id={`${optionsId}-hint`} className="text-xs text-ink-3">{disabledHint}</span>}
        {canCancel && planId !== undefined ? (
          <Button
            variant="danger"
            size="lg"
            className="ms-auto"
            icon={<Trash2 aria-hidden="true" />}
            disabled={locked}
            onClick={() => setCancelOpen(true)}
          >
            Cancel this plan
          </Button>
        ) : null}
      </div>}

      {canCancel && planId !== undefined ? (
        <Dialog
          open={visible && cancelOpen}
          onOpenChange={setCancelOpen}
          size="sm"
          title="Cancel this plan"
          description="Closes the plan and its open task, and stops generating new ones. Recorded history is kept — cancelling a plan never deletes what was done."
          footer={
            <>
              <Button variant="ghost" onClick={() => setCancelOpen(false)}>
                Keep the plan
              </Button>
              <Button
                variant="danger"
                loading={cancel.pending}
                onClick={() =>
                  void cancel
                    .run({
                      planId,
                      reason: cancelReason.trim() === "" ? undefined : cancelReason.trim(),
                      idempotencyKey: cancel.requestKey,
                    })
                    .then((result) => {
                      if (result === null) return;
                      if (formScope.current) clearEditorDirty(formScope.current);
                      if (onSaved) onSaved();
                      else router.push("/plans");
                    })
                }
              >
                Cancel the plan
              </Button>
            </>
          }
        >
          <Field label="Why" help="Optional, and kept on the plan.">
            {({ id }) => (
              <Input
                id={id}
                value={cancelReason}
                placeholder="The unit was removed"
                onChange={(event) => setCancelReason(event.target.value)}
              />
            )}
          </Field>
        </Dialog>
      ) : null}
    </form>
  );
}

function seedNeedsDate(kind: SeedExplanationKind | undefined): boolean {
  return kind === "first_due_date" || kind === "baseline_exact" || kind === "baseline_approx" || kind === "user_chosen";
}
