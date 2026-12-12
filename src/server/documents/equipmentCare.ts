import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink, documentText, maintenancePlan } from "@/db/schema";
import { describeStoredRule, parseRecurrenceRule } from "@/domain/recurrence";
import type { ManualReminder } from "@/features/maintenance/excerptInterval";
import { manualTaskKey, readManualIndex } from "./manualIndex";
import { EXTRACTOR_VERSION } from "./text";

interface CareItem {
  reminder: ManualReminder;
  conflict: boolean;
  sources: { id: string; name: string; page: number }[];
  existing: { id: string; paused: boolean; rule: string; matches: boolean }[];
}

// Opening equipment should never read the original PDFs. Bound the total work
// on this overview. The file reader can check larger manuals individually.
const MAX_FILES = 8;
const MAX_INDEX_BYTES = 500_000;
export function equipmentCare(db: Db, unitId: string) {
  const files = db.selectDistinct({
    id: attachment.id, name: sql<string>`coalesce(nullif(trim(${attachment.caption}), ''), ${attachment.originalFilename})`,
    bytes: sql<number>`length(cast(${documentText.pagesJson} as blob))`,
  }).from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .innerJoin(attachment, eq(attachment.id, attachmentLink.attachmentId))
    .innerJoin(documentText, and(eq(documentText.attachmentId, attachment.id),
      eq(documentText.sha256, attachment.sha256), eq(documentText.extractorVersion, EXTRACTOR_VERSION)))
    .where(and(eq(asset.id, unitId), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
      eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "manual"), eq(attachment.mime, "application/pdf"),
      inArray(documentText.status, ["ready", "truncated"])))
    .orderBy(asc(attachment.id)).limit(MAX_FILES + 1).all();
  const tasks = new Map<string, CareItem>();
  let partial = files.length > MAX_FILES;
  let remaining = MAX_INDEX_BYTES;
  for (const file of files.slice(0, MAX_FILES)) {
    if (file.bytes > remaining) { partial = true; continue; }
    remaining -= file.bytes;
    const index = readManualIndex(db, file.id);
    if (!("suggestions" in index)) continue;
    if (index.status === "truncated") partial = true;
    for (const { reminder, pages, conflictingPage } of index.suggestions) {
      const key = manualTaskKey(reminder.text);
      const item: CareItem = tasks.get(key) ?? { reminder, conflict: false, sources: [], existing: [] };
      const intervals = (value: ManualReminder) => JSON.stringify(value.choices ?? value.interval);
      // A repeated instruction is one suggestion. If the manuals disagree,
      // send the reader to both sources instead of guessing an interval.
      if (conflictingPage || intervals(item.reminder) !== intervals(reminder) ||
          ((reminder.choices || item.reminder.choices) && reminder.instruction !== item.reminder.instruction)) {
        item.conflict = true;
      }
      for (const page of new Set(conflictingPage ? [...pages, conflictingPage] : pages)) {
        item.sources.push({ id: file.id, name: file.name, page });
      }
      tasks.set(key, item);
    }
  }
  if (tasks.size) {
    const rules = db.select({ id: maintenancePlan.id, title: maintenancePlan.title,
      status: maintenancePlan.status, recurrence: maintenancePlan.recurrenceJson }).from(maintenancePlan)
      .where(and(eq(maintenancePlan.assetId, unitId), inArray(maintenancePlan.status, ["active", "paused"]),
        inArray(maintenancePlan.scheduleKind, ["fixed_calendar", "seasonal_window", "interval_from_completion"])))
      .orderBy(asc(maintenancePlan.status), asc(maintenancePlan.id)).all();
    for (const rule of rules) {
      const item = tasks.get(manualTaskKey(rule.title));
      if (!item) continue;
      const { interval, choices } = item.reminder;
      let matches = false;
      try {
        const parsed = parseRecurrenceRule(rule.recurrence);
        matches = parsed.kind === "interval_from_completion" &&
          (choices ?? [interval]).some(option => option.every === parsed.every && option.unit === parsed.unit);
      } catch {
        // Keep a link to the unreadable rule so it can be inspected.
      }
      item.existing.push({ id: rule.id, rule: describeStoredRule(rule.recurrence), paused: rule.status === "paused", matches });
    }
  }
  const items = [...tasks.values()];
  return { items: items.slice(0, 16), partial: partial || items.length > 16 };
}
