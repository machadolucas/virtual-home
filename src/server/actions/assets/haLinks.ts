"use server";

import { createHash } from "node:crypto";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { getDb, readTx, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { asset, assetHaLink, haDevice, haEntity, idempotencyKey } from "@/db/schema";
import { NotFoundError, ValidationError } from "@/domain/errors";
import { raiseAlert, resolveAlert, writeAudit, type DomainContext } from "@/domain/inventory";
import { action, DEVICE_LINK_RECEIPT_PREFIX, freshAction } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { equipmentDeviceChoices, linkTarget } from "@/server/queries/ha/equipmentDevices";
import { powerReadingReview } from "@/server/queries/assets/powerReadingReview";
import { missingRepairSource, readRepairChoices } from "@/server/queries/assets/repair";
import { insertDeviceLink, insertEntityLink } from "./linkWrites";
import { linkHaDeviceInput, linkHaEntityInput, relinkHaInput, setLinkStateInput, unlinkHaInput } from "./schemas";

/**
 * Creating, repairing and removing the Home Assistant link.
 *
 * The rule these actions exist to keep (§7.2): **relinking is never automatic.** Repointing a link
 * asserts that a new registry entry is physically the same device as the old one, and only the
 * household can make that claim. The worker restores a verified existing identity. `relinkHa` instead requires a
 * member to review the current candidate before moving the link.
 */

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function checkReviewedLink(link: typeof assetHaLink.$inferSelect, accountId: string, expected?: {
  accountId: string; targetId: string | null; state: string; changedAtMs: number | null;
}): void {
  if (!expected) return;
  if (expected.accountId !== accountId) throw new HttpError(403, "ha_link_account_changed");
  if ((link.haEntityRegistryId ?? link.haDeviceId) !== expected.targetId || link.linkState !== expected.state ||
      link.linkStateChangedAtMs !== expected.changedAtMs) throw new ValidationError("ha_repair_changed", "Review the updated equipment connection.");
}

function revalidateLinks(assetId: string): void {
  revalidatePath(`/equipment/${assetId}`);
  revalidatePath("/equipment");
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
}

export const linkHaEntity = action(linkHaEntityInput, async (input, session) => {
  if (input.expectedAccountId && input.expectedAccountId !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { db } = getDb();
  const linkId = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const target = linkTarget(tx, input.assetId);
      if (!target) throw new ValidationError("ha_target_inactive", "Choose active equipment.");
      if (input.fromDevice) {
        const { lookup, deviceId, reviewKey } = input.fromDevice;
        const reviewed = equipmentDeviceChoices(tx, target, { query: lookup }).devices[0];
        if (!input.expectedAccountId || reviewed?.id !== deviceId || reviewed.reviewKey !== reviewKey ||
            reviewed.matchedReading?.registryId !== input.registryId ||
            (reviewed.matchedReading.previousAddress ?? reviewed.matchedReading.entityId) !== lookup) {
          throw new ValidationError("ha_device_changed", "Check the selected reading again.");
        }
      }
      if (input.expectedAccountId) {
        const selected = tx.select({ hidden: haEntity.hiddenBy, disabled: haEntity.disabledBy, removed: haEntity.removedAtMs,
          deviceDisabled: haDevice.disabledBy, deviceRemoved: haDevice.removedAtMs }).from(haEntity)
          .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId)).where(eq(haEntity.registryId, input.registryId)).get();
        if (!selected || Object.values(selected).some(value => value !== null)) throw new ValidationError("ha_entity_unavailable", "Choose another entity.");
        if (input.role === "primary") {
          const existing = tx.select({ id: assetHaLink.id }).from(assetHaLink).where(and(eq(assetHaLink.assetId, input.assetId),
            eq(assetHaLink.role, "primary"), eq(assetHaLink.linkKind, "device"))).get();
          if (existing && existing.id !== input.replaceDevicePrimaryId) throw new ValidationError("ha_device_primary_changed", "Review the current device link.");
        }
      }
      const id = insertEntityLink(tx, ctx, {
        assetId: input.assetId,
        registryId: input.registryId,
        role: input.role,
        notes: input.notes ?? null,
        atMs: nowMs(),
      });
      // The asset now has a link, so the "link this unit" alert (raised by `replaceAsset`) is
      // answered. Resolving here rather than waiting for the worker keeps the page honest.
      resolveAlert(tx, ctx, `ha_link_missing:asset:${input.assetId}`);
      return id;
    }),
  );
  revalidateLinks(input.assetId);
  return { linkId };
});

export const linkHaDevice = action(linkHaDeviceInput, async (input, session) => {
  const { db } = getDb();
  const linkId = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      if (!linkTarget(tx, input.assetId)) throw new ValidationError("ha_target_inactive", "Choose active equipment.");
      const id = insertDeviceLink(tx, ctx, {
        assetId: input.assetId,
        deviceId: input.deviceId,
        role: input.role,
        notes: input.notes ?? null,
        atMs: nowMs(),
      });
      resolveAlert(tx, ctx, `ha_link_missing:asset:${input.assetId}`);
      return id;
    }),
  );
  revalidateLinks(input.assetId);
  return { linkId };
});

/**
 * Point a broken link at a live registry entry.
 *
 * Only a `missing` link may be repaired: repointing an `active` link would be a silent identity
 * change on something that currently works, and that is a different, more dangerous operation than
 * "the thing I linked came back with a new id".
 */
export const relinkHa = freshAction(relinkHaInput, ({ requestId, ...input }, session) => {
  const userId = session.user.id;
  if (input.expectedAccountId !== userId) throw new HttpError(403, "ha_link_account_changed");
  const key = requestId && DEVICE_LINK_RECEIPT_PREFIX + "repair:" + digest([userId, requestId]);
  const payload = digest(input);
  mapDomainErrors(() => writeTx(getDb().db, tx => {
    if (key) {
      const prior = tx.select().from(idempotencyKey).where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
      if (prior) {
        const receipt = JSON.parse(prior.responseJson) as { payload: string };
        if (receipt.payload !== payload) throw new HttpError(409, "ha_repair_changed");
        return;
      }
    }
    repairReviewedLink(tx, userContext(session, tx), input);
    if (key) tx.insert(idempotencyKey).values({ key, userId, createdAtMs: nowMs(), responseJson: JSON.stringify({ payload }) }).run();
  }));
  revalidateLinks(input.assetId);
  return { linkId: input.linkId };
});

function repairReviewedLink(tx: Db, ctx: DomainContext,
  input: Pick<z.infer<typeof relinkHaInput>, "assetId" | "linkId" | "registryId" | "reviewKey" | "suggested">, fromBell = false) {
  const link = tx.select().from(assetHaLink).where(eq(assetHaLink.id, input.linkId)).get();
  if (!link) throw new NotFoundError("asset_ha_link", input.linkId);
  if (link.assetId !== input.assetId) {
    throw new ValidationError("link_asset_mismatch", "that link belongs to another unit");
  }
  if (link.linkState !== "missing") {
    throw new ValidationError(
      "link_not_missing",
      "only a link whose Home Assistant entry has disappeared can be repointed",
      { linkState: link.linkState },
    );
  }
  const source = missingRepairSource(tx, input.assetId, input.linkId);
  if (!source) throw new ValidationError("ha_repair_changed", "Review the current equipment link.");
  // A preselected reading must still be the sole safe candidate. A manually selected
  // replacement can legitimately have alternatives and may have come from search.
  const reviewed = readRepairChoices(tx, source, input.suggested ? {} : { selectedId: input.registryId }).options[0];
  if (!reviewed || reviewed.id !== input.registryId || reviewed.suggested !== input.suggested || reviewed.reviewKey !== input.reviewKey) {
    throw new ValidationError("ha_repair_changed", "The replacement or its equipment links changed. Review the current options.");
  }
  const entity = link.linkKind === "entity" ? tx.select().from(haEntity)
    .where(eq(haEntity.registryId, input.registryId)).get() : undefined;
  const target = entity ? { haEntityRegistryId: entity.registryId, entityIdSnapshot: entity.entityId,
    uniqueIdSnapshot: entity.uniqueId, platformSnapshot: entity.platform } : { haDeviceId: input.registryId, importedDeviceName: null };
  const at = nowMs();
  tx.update(assetHaLink)
    .set({
      ...target,
      linkState: "active",
      linkStateChangedAtMs: at,
      updatedAtMs: at,
      updatedBy: ctx.actorUserId,
    })
    .where(eq(assetHaLink.id, input.linkId))
    .run();

  writeAudit(tx, ctx, {
    entityTable: "asset_ha_link",
    entityId: input.linkId,
    action: "ha_link_repaired",
    summary: `repointed to ${reviewed.address}`,
    changes: {
      [entity ? "ha_entity_registry_id" : "ha_device_id"]: [source.previousId, input.registryId],
      link_state: [link.linkState, "active"],
    },
  });
  resolveAlert(tx, ctx, `ha_link_missing:${link.id}`);
  if (!fromBell) resolveAlert(tx, ctx, `ha_link_missing:asset:${input.assetId}`);
}

const ids = (max: number) => z.array(z.string().min(1).max(200)).min(1).max(max)
  .refine(values => new Set(values).size === values.length);
const alertList = z.strictObject({ alertIds: ids(64) });

/** Never run registry searches on the recurring notification poll. */
export const reviewPowerReadings = freshAction(alertList, ({ alertIds }, session) => {
  const { reviewKey, choices, limited } = readTx(getDb().db, tx => powerReadingReview(tx, alertIds));
  return {
    alertIds, reviewKey, limited, expectedAccountId: session.user.id, requestId: newId(),
    choices: choices.map(({ alertId, equipment, room, previous, label, proposed, context }) =>
      ({ alertId, equipment, room, previous, label, proposed, context })),
  };
});

const repairs = alertList.extend({
  selected: ids(8), reviewKey: z.string().regex(/^[a-f0-9]{64}$/),
  expectedAccountId: z.string().min(1).max(240), requestId: z.uuid(),
});

/** Confirm only the rows the member chose. The entire proposed list must still match,
 * including alternatives and dependencies that could have changed since inspection. */
export const reconnectPowerReadings = freshAction(repairs, (input, session) => {
  const userId = session.user.id;
  if (input.expectedAccountId !== userId) throw new HttpError(403, "ha_link_account_changed");
  const key = DEVICE_LINK_RECEIPT_PREFIX + "power:" + digest([userId, input.requestId]);
  const payload = digest(input);
  const saved = mapDomainErrors(() => writeTx(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey).where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (prior) {
      const receipt = JSON.parse(prior.responseJson) as { payload: string; assetIds: string[] };
      if (payload !== receipt.payload) throw new HttpError(409, "ha_repair_changed");
      return receipt.assetIds;
    }
    const { reviewKey, choices } = powerReadingReview(tx, input.alertIds);
    const selected = choices.filter(choice => input.selected.includes(choice.alertId));
    if (reviewKey !== input.reviewKey || selected.length !== input.selected.length) throw new HttpError(409, "ha_repair_changed");
    const ctx = userContext(session, tx);
    for (const choice of selected) repairReviewedLink(tx, ctx, choice, true);
    const assetIds = selected.map(choice => choice.assetId);
    tx.insert(idempotencyKey).values({ key, userId, createdAtMs: nowMs(), responseJson: JSON.stringify({ payload, assetIds }) }).run();
    return assetIds;
  }));
  for (const id of saved) revalidateLinks(id);
  return { count: saved.length };
});

/**
 * Retire or reactivate a link without deleting it.
 *
 * `missing` and `replaced` are states the system assigns, so they are not offered here: a person
 * choosing "missing" by hand would be asserting something about Home Assistant that only a sync
 * can establish.
 */
export const setHaLinkState = action(setLinkStateInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const link = tx.select().from(assetHaLink).where(eq(assetHaLink.id, input.linkId)).get();
      if (!link) throw new NotFoundError("asset_ha_link", input.linkId);
      checkReviewedLink(link, session.user.id, input.expected);
      if (link.assetId !== input.assetId) {
        throw new ValidationError("link_asset_mismatch", "that link belongs to another unit");
      }
      if (input.linkState === "active" && link.linkState === "missing") {
        throw new ValidationError(
          "link_still_missing",
          "the Home Assistant entry is gone — repoint the link instead of marking it active",
        );
      }
      let nextState: "active" | "retired" | "missing" = input.linkState;
      if (input.linkState === "active") {
        const equipment = tx.select().from(asset).where(eq(asset.id, input.assetId)).get();
        if (!equipment || !["installed", "planned"].includes(equipment.status)) throw new ValidationError("ha_repair_changed", "This equipment is no longer active.");
        const target = link.linkKind === "device" ? tx.select().from(haDevice).where(eq(haDevice.deviceId, link.haDeviceId!)).get()
          : tx.select().from(haEntity).where(eq(haEntity.registryId, link.haEntityRegistryId ?? "")).get();
        if (!target || target.removedAtMs !== null || ("entityId" in target && target.registryId === target.entityId)) {
          nextState = "missing";
          raiseAlert(tx, ctx, { kind: "ha_link_missing", severity: "warning", entityTable: "asset_ha_link", entityId: link.id,
            dedupeKey: `ha_link_missing:${link.id}`, title: `Review the Home Assistant link for ${equipment.name}`,
            body: "The previous registry identity could not be verified. Review replacements in Connections." });
        }
      }
      const at = nowMs();
      tx.update(assetHaLink)
        .set({
          linkState: nextState,
          linkStateChangedAtMs: at,
          updatedAtMs: at,
          updatedBy: ctx.actorUserId,
        })
        .where(eq(assetHaLink.id, input.linkId))
        .run();
      if (input.linkState === "retired") resolveAlert(tx, ctx, `ha_link_missing:${link.id}`);
      writeAudit(tx, ctx, {
        entityTable: "asset_ha_link",
        entityId: input.linkId,
        action: "updated",
        summary: `link ${nextState}`,
        changes: { link_state: [link.linkState, nextState] },
      });
    }),
  );
  revalidateLinks(input.assetId);
  return { linkId: input.linkId };
});

/**
 * Remove a link entirely.
 *
 * This *is* a delete, unlike retiring: it is for a link that was created by mistake, where keeping
 * a row saying "we once wrongly connected the sauna heater to the doorbell" is noise rather than
 * history. The audit row records that it happened.
 */
export const unlinkHa = action(unlinkHaInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const link = tx.select().from(assetHaLink).where(eq(assetHaLink.id, input.linkId)).get();
      if (!link) throw new NotFoundError("asset_ha_link", input.linkId);
      checkReviewedLink(link, session.user.id, input.expected);
      if (link.assetId !== input.assetId) {
        throw new ValidationError("link_asset_mismatch", "that link belongs to another unit");
      }
      tx.delete(assetHaLink).where(eq(assetHaLink.id, input.linkId)).run();
      resolveAlert(tx, ctx, `ha_link_missing:${link.id}`);
      writeAudit(tx, ctx, {
        entityTable: "asset",
        entityId: input.assetId,
        action: "updated",
        summary: `Home Assistant link removed (${link.entityIdSnapshot ?? link.haDeviceId ?? link.id})`,
      });
    }),
  );
  revalidateLinks(input.assetId);
  return { ok: true as const };
});
