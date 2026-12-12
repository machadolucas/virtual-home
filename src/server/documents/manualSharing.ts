import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink, idempotencyKey, MANUAL_SHARE_RECEIPT_PREFIX } from "@/db/schema";
import { HttpError } from "@/server/api/handler";
import { documentEquipmentTargets, linkDocument } from "./service";

const id = z.string().min(1).max(200);
export const manualMatchesInput = z.strictObject({ fileId: id, expectedAccountId: id });
export const shareManualInput = manualMatchesInput.extend({
  requestId: z.string().min(8).max(200), sourceLinkId: id,
  targets: z.array(z.strictObject({ assetId: id, reviewHash: z.string().regex(/^[a-f0-9]{64}$/) }))
    .min(1).max(100).refine(rows => new Set(rows.map(row => row.assetId)).size === rows.length),
});
export type ShareManualInput = z.infer<typeof shareManualInput>;
export type ManualMatchGroup = {
  sourceLinkId: string; sourceName: string; product: string;
  units: Array<{ assetId: string; name: string; detail: string; reviewHash: string }>;
};

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Preserve punctuation and internal spacing. Even a small model suffix can distinguish two products.
function identifier(value: string | null) {
  const text = value?.trim().toLowerCase();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return null;
  const label = text.replace(/[^\p{L}\p{N}]/gu, "");
  return /^(unknown|unknownmodel|unknownmanufacturer|none|nil|null|undefined|na|notapplicable|notavailable|unspecified|other|generic|default|model|manufacturer|tbd|tuntematon|eitietoa|0+)$/.test(label) ? null : text;
}

export function productKey(make: string | null, model: string | null): string | null {
  const maker = identifier(make);
  const variant = identifier(model);
  return maker && variant ? JSON.stringify([maker, variant]) : null;
}

type Unit = ReturnType<typeof documentEquipmentTargets>[number];
const fileInfo = { id: attachment.id, sha256: attachment.sha256, mime: attachment.mime,
  caption: attachment.caption, originalFilename: attachment.originalFilename, byteSize: attachment.byteSize };
function reviewHash(file: Pick<typeof attachment.$inferSelect, keyof typeof fileInfo>, sourceLinkId: string,
  source: Unit, product: string, target: Unit) {
  return hash([file.id, file.sha256, file.caption, file.originalFilename, sourceLinkId, source, product, target]);
}

/** Look from an installed unit back to manuals already filed on this model. Fetch all
 * source labels together, and keep the first eligible source per file just like manualMatches. */
export function manualsForModel(db: Db, unitId: string) {
  const active = and(eq(asset.status, "installed"), isNull(asset.replacedByAssetId));
  const target = db.select({ make: asset.manufacturer, model: asset.modelName }).from(asset)
    .where(and(active, eq(asset.id, unitId))).get();
  const product = target && productKey(target.make, target.model);
  if (!product) return [];
  const filed = db.select({ id: attachmentLink.attachmentId }).from(attachmentLink)
    .where(and(eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.entityId, unitId)));
  const rows = db.select({ ...fileInfo, sourceLinkId: attachmentLink.id, sourceId: asset.id,
    make: asset.manufacturer, model: asset.modelName }).from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .innerJoin(attachment, eq(attachment.id, attachmentLink.attachmentId))
    .where(and(active, eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "manual"),
      notInArray(attachment.id, filed)))
    .orderBy(asc(attachmentLink.id)).all();
  const manuals = new Map<string, typeof rows[number]>();
  for (const row of rows) {
    if (!manuals.has(row.id) && (row.mime === "application/pdf" || row.mime.startsWith("image/")) &&
        productKey(row.make, row.model) === product) manuals.set(row.id, row);
  }
  if (!manuals.size) return [];
  const sources = [...manuals.values()];
  const ids = [...new Set([unitId, ...sources.map(row => row.sourceId)])];
  const units = new Map(documentEquipmentTargets(db, ids).map(unit => [unit.id, unit]));
  const unit = units.get(unitId);
  if (!unit) return [];
  return sources.flatMap(file => {
    const source = units.get(file.sourceId);
    if (!source) return [];
    return [{ id: file.id, caption: file.caption, originalFilename: file.originalFilename, byteSize: file.byteSize,
      sourceLinkId: file.sourceLinkId, sourceName: source.name, sourceDetail: source.detail,
      reviewHash: reviewHash(file, file.sourceLinkId, source, product, unit) }];
  }).sort((a, b) => (a.caption || a.originalFilename).localeCompare(b.caption || b.originalFilename));
}

/** Rebuild the same evidence for a read and for a save. Only the reviewed source and targets matter on save. */
export function manualMatches(db: Db, fileId: string, selection?: Pick<ShareManualInput, "sourceLinkId" | "targets">) {
  const file = db.select(fileInfo).from(attachment)
    .where(eq(attachment.id, fileId)).get();
  if (!file || (file.mime !== "application/pdf" && !file.mime.startsWith("image/"))) return [];
  const links = db.select({ id: attachmentLink.id, assetId: attachmentLink.entityId, role: attachmentLink.role })
    .from(attachmentLink).where(and(eq(attachmentLink.attachmentId, fileId), eq(attachmentLink.entityKind, "asset")))
    .orderBy(asc(attachmentLink.id)).all();
  const sources = links.filter(link => link.role === "manual" && (!selection || selection.sourceLinkId === link.id));
  if (!sources.length) return [];
  const linked = new Set(links.map(link => link.assetId));
  const requested = selection && [...sources.map(link => link.assetId), ...selection.targets.map(row => row.assetId)];
  const units = db.select({ id: asset.id, name: asset.name, make: asset.manufacturer, model: asset.modelName }).from(asset)
    .where(and(eq(asset.status, "installed"), isNull(asset.replacedByAssetId), requested && inArray(asset.id, requested))).all();
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const groups = new Map<string, ManualMatchGroup & { sourceId: string }>();
  const products = new Map<string, string>();
  for (const unit of units) {
    const product = productKey(unit.make, unit.model);
    if (product) products.set(unit.id, product);
  }
  for (const link of sources) {
    const key = products.get(link.assetId);
    const source = byId.get(link.assetId);
    if (!key || !source || groups.has(key)) continue;
    groups.set(key, {
      sourceId: source.id, sourceLinkId: link.id, sourceName: source.name,
      product: [source.make?.trim(), source.model?.trim()].join(" "), units: [],
    });
  }
  const candidates = units.filter(unit => !linked.has(unit.id) && groups.has(products.get(unit.id) ?? ""));
  if (!candidates.length) return [];
  const ids = candidates.map(row => row.id);
  for (const group of groups.values()) ids.push(group.sourceId);
  const equipment = new Map(documentEquipmentTargets(db, ids).map(unit => [unit.id, unit]));
  for (const unit of equipment.values()) {
    if (linked.has(unit.id)) continue;
    const product = products.get(unit.id);
    if (!product) continue;
    const group = groups.get(product);
    if (!group) continue;
    const source = equipment.get(group.sourceId);
    if (source) group.units.push({ assetId: unit.id, name: unit.name, detail: unit.detail,
      reviewHash: reviewHash(file, group.sourceLinkId, source, product, unit) });
  }
  return [...groups.values()].filter(group => group.units.length);
}

/** Caller holds writeTx. Validate every selected unit before linking any of them. */
export function shareManual(db: Db, userId: string, input: ShareManualInput) {
  const { requestId, fileId, targets } = input;
  const key = MANUAL_SHARE_RECEIPT_PREFIX + hash([userId, requestId]);
  const payloadHash = hash(input);
  const prior = db.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
  if (prior) {
    if (prior.userId !== userId || prior.responseJson !== JSON.stringify({ payloadHash })) throw new HttpError(409, "manual_request_changed");
  } else {
    const [group] = manualMatches(db, fileId, input);
    const current = new Map(group?.units.map(unit => [unit.assetId, unit.reviewHash]));
    if (targets.some(target => current.get(target.assetId) !== target.reviewHash)) throw new HttpError(409, "manual_matches_changed");
    for (const { assetId } of targets) {
      linkDocument(db, userId, { attachmentId: fileId, entityKind: "asset", entityId: assetId, role: "manual" });
    }
    db.insert(idempotencyKey).values({ key, userId, createdAtMs: Date.now(), responseJson: JSON.stringify({ payloadHash }) }).run();
  }
  // Return today's links on confirmation. A later unlink or change of role must survive a retry.
  const ids = targets.map(row => row.assetId);
  const equipment = new Map(documentEquipmentTargets(db, ids).map(unit => [unit.id, unit]));
  const links = db.select({ id: attachmentLink.id, entityId: attachmentLink.entityId, role: attachmentLink.role })
    .from(attachmentLink).where(and(eq(attachmentLink.attachmentId, fileId), eq(attachmentLink.entityKind, "asset"),
      inArray(attachmentLink.entityId, ids))).all().map(row => {
      const unit = equipment.get(row.entityId);
      return { ...row, entityKind: "asset", href: unit ? "/equipment/" + encodeURIComponent(unit.id) : null,
        name: unit?.name ?? "Removed equipment", statusLabel: unit?.statusLabel, detail: unit?.detail };
    });
  return { ids, links };
}
