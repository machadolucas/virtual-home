import type { EquipmentListRow } from "@/server/queries/assets/list";

type Summary = Pick<EquipmentListRow, "linkState" | "battery" | "overdueTaskCount">;
export const EQUIPMENT_ISSUES = ["missing", "low", "due", "unread", "battery"] as const;
export type EquipmentIssue = typeof EQUIPMENT_ISSUES[number];
export const ISSUE_LABEL: Record<EquipmentIssue, string> = {
  missing: "Missing links",
  low: "Low battery",
  due: "Due now",
  unread: "Old or missing battery reading",
  battery: "Has battery link",
};

/** Reuse the status shown on each unit. A unit can match multiple filters, once per filter. */
export function matchesIssue(issue: EquipmentIssue | "", row: Summary): boolean {
  switch (issue) {
    case "": return true;
    case "missing": return row.linkState === "missing";
    case "low": return row.battery?.state === "value" && row.battery.low;
    case "unread": return row.battery?.state === "stale" || row.battery?.state === "unknown";
    case "due": return row.overdueTaskCount > 0;
    case "battery": return row.battery !== null;
  }
}

export function issueCounts(rows: readonly Summary[], selected: EquipmentIssue | "") {
  return EQUIPMENT_ISSUES.flatMap(value => {
    const count = rows.reduce((total, row) => total + Number(matchesIssue(value, row)), 0);
    return count || value === selected ? [{ value, count }] : [];
  });
}
