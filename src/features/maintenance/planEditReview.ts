import { z } from "zod";
import { describeRule, recurrenceRuleSchema } from "@/domain/recurrence";
import { SCHEDULE_FORM_KINDS } from "./schedule";
import type { PlanFormProps } from "./PlanForm";

const snapshot = z.object({
  title: z.string(), description: z.string().nullable(), procedureId: z.string().nullable(),
  rule: recurrenceRuleSchema, scheduleFormKind: z.enum(SCHEDULE_FORM_KINDS),
  assignmentMode: z.enum(["user", "shared"]), assigneeUserId: z.string().nullable(),
  priority: z.enum(["low", "normal", "high", "urgent"]), estimatedMinutes: z.number().nullable(),
  requiresProfessional: z.boolean(), defaultProviderId: z.string().nullable(),
  status: z.enum(["active", "paused"]),
});
export type PlanFields = z.infer<typeof snapshot>;

const conflict = z.object({
  fields: z.array(z.enum(["title", "description", "procedureId", "schedule", "assignment",
    "priority", "estimatedMinutes", "professional", "status"])).min(1),
  current: snapshot,
});

type Options = Pick<PlanFormProps, "procedures" | "members" | "providers">;

export function planEditConflict(details: unknown, options: Options, draft: PlanFields | null) {
  const result = conflict.safeParse(details);
  if (!result.success) return null;
  const { fields, current } = result.data;
  if (current.rule.kind !== current.scheduleFormKind) return null;
  const saved = displayFields(fields, current, options);
  const mine = draft ? displayFields(fields, draft, options) : null;
  return {
    values: saved.values,
    rows: saved.rows.map((row, index) => ({ ...row, mine: mine?.rows[index]?.value })),
  };
}

function displayFields(fields: z.infer<typeof conflict>["fields"], current: PlanFields, options: Options) {
  const findName = (options: PlanFormProps["providers"], id: string | null) =>
    id ? options.find(o => o.value === id)?.label ?? "Unavailable" : "None";

  // Advance only the answers shown for review. Other untouched answers may have changed too.
  const values: Partial<PlanFields> = {};
  const rows: { label: string; value: string }[] = [];
  for (const field of fields) {
    switch (field) {
      case "title":
        values.title = current.title;
        rows.push({ label: "Title", value: current.title });
        break;
      case "description":
        values.description = current.description;
        rows.push({ label: "Notes", value: current.description || "None" });
        break;
      case "procedureId":
        values.procedureId = current.procedureId;
        rows.push({ label: "Instructions", value: findName(options.procedures, current.procedureId) });
        break;
      case "schedule":
        values.rule = current.rule;
        values.scheduleFormKind = current.scheduleFormKind;
        rows.push({ label: "Schedule", value: describeRule(current.rule) });
        break;
      case "assignment":
        values.assignmentMode = current.assignmentMode;
        values.assigneeUserId = current.assigneeUserId;
        rows.push({ label: "Assigned to", value: current.assignmentMode === "shared" ? "Household"
          : options.members.find(m => m.id === current.assigneeUserId)?.name ?? "Unavailable member" });
        break;
      case "priority":
        values.priority = current.priority;
        rows.push({ label: "Priority", value: current.priority });
        break;
      case "estimatedMinutes":
        values.estimatedMinutes = current.estimatedMinutes;
        rows.push({ label: "Time", value: current.estimatedMinutes ? current.estimatedMinutes + " min" : "No estimate" });
        break;
      case "professional":
        values.requiresProfessional = current.requiresProfessional;
        values.defaultProviderId = current.defaultProviderId;
        rows.push({ label: "Professional", value: [current.requiresProfessional ? "Required" : "Optional",
          findName(options.providers, current.defaultProviderId)].join(" · ") });
        break;
      case "status":
        values.status = current.status;
        rows.push({ label: "Status", value: current.status });
        break;
    }
  }
  return { values, rows };
}
