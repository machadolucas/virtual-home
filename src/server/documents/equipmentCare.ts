import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink, documentText, maintenancePlan, planFileCitation, planMaterial } from "@/db/schema";
import { computeNextDue, describeStoredRule, parseRecurrenceRule } from "@/domain/recurrence";
import { readPageInstructions, type PageInstructions } from "@/server/queries/maintenance/planFile";
import type { ManualReminder, ExcerptInterval } from "@/features/maintenance/excerptInterval";
import { manualTaskKey, readManualIndex } from "./manualIndex";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { documentEquipmentTargets } from "./service";
import { EXTRACTOR_VERSION } from "./text";

interface CareItem {
  reminder: ManualReminder;
  conflict: boolean;
  sources: { id: string; name: string; page: number }[];
  existing: { id: string; paused: boolean; rule: string; matches: boolean;
    repeat?: { fileId: string; page: number; interval: ExcerptInterval; procedureId: string | null; updated: number };
  }[];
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
      status: maintenancePlan.status, recurrence: maintenancePlan.recurrenceJson, updated: maintenancePlan.updatedAtMs,
      procedureId: maintenancePlan.procedureId, fileId: planFileCitation.attachmentId, page: planFileCitation.page,
      simple: sql<number>`${maintenancePlan.requiresProfessional}=0 and ${maintenancePlan.defaultProviderId} is null
        and ${maintenancePlan.pinProcedureVersionId} is null and ${maintenancePlan.description} is null
        and ${maintenancePlan.priority}='normal' and ${maintenancePlan.estimatedMinutes} is null
        and not exists(select 1 from ${planMaterial} where ${planMaterial.planId}=${maintenancePlan.id})`,
    }).from(maintenancePlan).leftJoin(planFileCitation, eq(planFileCitation.planId, maintenancePlan.id))
      .where(and(eq(maintenancePlan.assetId, unitId), inArray(maintenancePlan.status, ["active", "paused"]),
        inArray(maintenancePlan.scheduleKind, ["fixed_calendar", "seasonal_window", "interval_from_completion"])))
      .orderBy(asc(maintenancePlan.status), asc(maintenancePlan.id)).all();
    for (const rule of rules) {
      const item = tasks.get(manualTaskKey(rule.title));
      if (!item) continue;
      const { interval, choices } = item.reminder;
      let matches = false;
      let repeat: CareItem["existing"][number]["repeat"];
      try {
        const parsed = parseRecurrenceRule(rule.recurrence);
        matches = parsed.kind === "interval_from_completion" &&
          (choices ?? [interval]).some(option => option.every === parsed.every && option.unit === parsed.unit);
        // Later additions use the same manual page and chosen interval. Never turn
        // professional, paused or customised work into a simplified household task.
        if (matches && rule.simple && rule.status === "active" && parsed.kind === "interval_from_completion" &&
            rule.fileId && rule.page && item.sources.some(file => file.id === rule.fileId && file.page === rule.page)) {
          repeat = { fileId: rule.fileId, page: rule.page, interval: { every: parsed.every, unit: parsed.unit },
            procedureId: rule.procedureId, updated: rule.updated };
        }
      } catch {
        // Keep a link to the unreadable rule so it can be inspected.
      }
      item.existing.push({ id: rule.id, rule: describeStoredRule(rule.recurrence), paused: rule.status === "paused", matches, repeat });
    }
  }
  const items = [...tasks.values()];
  return { items: items.slice(0, 16), partial: partial || items.length > 16 };
}

// The UI submits fingerprints, never a task title, link or date. Rebuild the choices
// under the write lock so a different manual, existing plan or new day requires review.
export function manualScheduleOptions(items: CareItem[], unitId: string, today: string, nowMs: number, tz: string,
  forOtherUnits = false) {
  return items.flatMap(({ reminder, conflict, existing, sources }) => {
    const original = existing.length === 1 ? existing[0] : undefined;
    const repeat = forOtherUnits && original?.repeat;
    if (conflict || (forOtherUnits ? !repeat : existing.length > 0) || !sources.length || reminder.text.length > 200) return [];
    const source = repeat ? sources.find(file => file.id === repeat.fileId && file.page === repeat.page)! : sources[0]!;
    const choices = (repeat ? [repeat.interval] : reminder.choices ?? [reminder.interval]).map(({ every, unit }) => {
      const rule = { v: 1, kind: "interval_from_completion", every, unit } as const;
      const due = computeNextDue(rule, { date: today, source: "user_chosen" }, nowMs, tz)!;
      const key = createHash("sha256").update(JSON.stringify([
        unitId, today, tz, sources, reminder, rule, due.dueDate, ...(repeat ? [original!.id, repeat] : []),
      ])).digest("hex");
      return { key, rule, due: due.dueDate };
    });
    return [{
      title: reminder.text, instruction: reminder.instruction, approximate: reminder.choices?.length === 1,
      source, choices, previousProcedure: repeat ? repeat.procedureId : null,
    }];
  });
}

/** Only offer published instructions which cite that exact page. A procedure
 * written for one physical unit must never silently become a shared guide. */
export function reviewedManualOptions(db: Db, items: CareItem[], unitId: string, today: string, nowMs: number, tz: string,
  forOtherUnits = false) {
  const pages = new Map<string, PageInstructions[]>();
  return manualScheduleOptions(items, unitId, today, nowMs, tz, forOtherUnits).flatMap(offer => {
    const { id, page } = offer.source;
    const key = JSON.stringify([id, page]);
    const guides = pages.get(key) ?? readPageInstructions(db, id, page).filter(guide => !guide.sourceAssetId);
    pages.set(key, guides);
    if (!offer.previousProcedure) return [{ ...offer, guides }];
    const shared = guides.find(guide => guide.procedureId === offer.previousProcedure);
    if (!shared) return [];
    // Reusing a schedule with steps also reuses its reviewed published version.
    const choices = offer.choices.map(choice => ({ ...choice,
      key: createHash("sha256").update(JSON.stringify([choice.key, shared])).digest("hex") }));
    return [{ ...offer, choices, guides: [shared] }];
  });
}

export const MAX_MANUAL_PLANS = 32;
type Offers = ReturnType<typeof manualScheduleOptions>;

/** Only apply the same page of one manual. A different manual on another unit
 * could contradict it, so leave that unit to its own review. Query the family
 * together without parsing a copy of the PDF index for each target. */
export function matchingScheduleUnits(db: Db, unitId: string, offers: Offers) {
  if (!offers.length) return [];
  const units = db.select({ id: asset.id, make: asset.manufacturer, model: asset.modelName, location: asset.locationId })
    .from(asset).where(and(eq(asset.status, "installed"), isNull(asset.replacedByAssetId))).all();
  const origin = units.find(unit => unit.id === unitId);
  const models = equipmentModels(db);
  const product = origin && models.get(origin.id)?.key;
  if (!product) return [];
  const family = units.filter(unit => models.get(unit.id)?.key === product);
  if (family.length < 2) return [];
  const byId = new Map(family.map(unit => [unit.id, unit]));
  const ids = [...byId.keys()];
  const fileIds = [...new Set(offers.map(offer => offer.source.id))];
  const files = db.select({ id: attachmentLink.id, file: attachmentLink.attachmentId, unit: attachmentLink.entityId,
    role: attachmentLink.role, hash: attachment.sha256 })
    .from(attachmentLink).innerJoin(attachment, eq(attachmentLink.attachmentId, attachment.id))
    .where(and(eq(attachmentLink.entityKind, "asset"), inArray(attachmentLink.entityId, ids),
      or(eq(attachmentLink.role, "manual"), inArray(attachmentLink.attachmentId, fileIds))))
    .orderBy(asc(attachmentLink.id)).all();
  const filings = new Map<string, typeof files>();
  for (const row of files) {
    const rows = filings.get(row.unit) ?? [];
    rows.push(row);
    filings.set(row.unit, rows);
  }
  const plans = db.select({ unit: maintenancePlan.assetId, title: maintenancePlan.title }).from(maintenancePlan)
    .where(and(inArray(maintenancePlan.assetId, ids), inArray(maintenancePlan.status, ["active", "paused"]),
      inArray(maintenancePlan.scheduleKind, ["fixed_calendar", "seasonal_window", "interval_from_completion"]))).all();
  const blocked = new Set(plans.map(plan => JSON.stringify([plan.unit, manualTaskKey(plan.title)])));
  const details = documentEquipmentTargets(db, ids, models);
  const from = details.find(row => row.id === unitId);
  return fileIds.flatMap(fileId => {
    const source = filings.get(unitId)?.find(row => row.file === fileId && row.role === "manual");
    if (!source || !from) return [];
    const fileOffers = offers.filter(offer => offer.source.id === fileId);
    return details.flatMap(unit => {
      if (unit.id === unitId) return [];
      const links = filings.get(unit.id) ?? [];
      if (links.some(row => row.role === "manual" ? row.file !== fileId : row.file === fileId)) return [];
      const current = links.find(row => row.file === fileId);
      const keys = fileOffers.filter(offer => !blocked.has(JSON.stringify([unit.id, manualTaskKey(offer.title)])))
        .flatMap(offer => offer.choices.map(choice => choice.key));
      if (!keys.length) return [];
      const review = createHash("sha256").update(JSON.stringify([
        product, origin, from, source, byId.get(unit.id), unit, current,
      ])).digest("hex");
      return [{ id: unit.id, name: unit.name, detail: unit.detail, review, keys, fileId, needsManual: !current }];
    });
  });
}
