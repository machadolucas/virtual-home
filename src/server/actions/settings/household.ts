"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import {
  HOUSEHOLD_SETTING_ID,
  appAlert,
  assetHaLink,
  conditionRule,
  haNotifyCommand,
  householdSetting,
  user,
  userNotifyDevice,
} from "@/db/schema";
import { NotFoundError, ValidationError } from "@/domain/errors";
import { writeAudit } from "@/domain/inventory";
import { isActiveMember } from "@/domain/memberAccess";
import { resolveMissingNotifyDeviceAlerts } from "@/domain/notify/alerts";
import { phoneServices } from "@/server/ha/notifyDirectory";
import { MOBILE_SERVICE_PATTERN, phoneChoices } from "@/features/settings/notify";
import { readMobileAppDevices } from "@/server/queries/ha/registry";
import { ownerAction } from "@/server/auth/owner";
import { action } from "@/server/api/action";
import { readAlerts } from "@/server/queries/settings/system";
import { readHouseholdRow, userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { DEFAULT_HOUSE_BACKGROUND, sameBackground } from "@/house/model/background";
import {
  acknowledgeAlertInput,
  addNotifyDeviceInput,
  householdSettingsInput,
  removeNotifyDeviceInput,
  setNotifyDeviceActiveInput,
  updateDisplayColorInput,
  updateHouseBackgroundInput,
} from "./schemas";

/**
 * Household settings, display colours, notify devices and alert acknowledgement.
 *
 * Note what is absent: creating a user, changing anybody's password, deleting a member. Those need
 * access to the machine (`pnpm vh-admin`) by design — there is no privileged tier in the browser to
 * do them from, and a household of two does not need one
 * (`docs/design-notes/auth-security-operations.md` §4.1).
 */

export const updateHouseholdSettings = action(householdSettingsInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const before = readHouseholdRow(tx);
      const next = {
        displayName: input.displayName,
        timezone: input.timezone,
        deliveryTime: input.deliveryTime,
        reminderIntervalDays: input.reminderIntervalDays,
        sendWindowStart: input.sendWindowStart,
        sendWindowEnd: input.sendWindowEnd,
        catchupGapMinutes: input.catchupGapMinutes,
        catchupDigestThreshold: input.catchupDigestThreshold,
        slotGraceMinutes: input.slotGraceMinutes,
        actionTtlDays: input.actionTtlDays,
        batteryThresholdPct: input.batteryThresholdPct,
        batteryClearPct: input.batteryClearPct,
        batterySustainMinutes: input.batterySustainMinutes,
        batteryClearSustainMinutes: input.batteryClearSustainMinutes,
        batteryStaleHours: input.batteryStaleHours,
        reorderHorizonDays: input.reorderHorizonDays,
        haBaseUrl: input.haBaseUrl,
        inventoryPushEnabled: input.inventoryPushEnabled,
        updatedAtMs: nowMs(),
        updatedBy: ctx.actorUserId,
      };
      // A rule can override just one side of the gap. Check the inherited side
      // again under the same lock as the settings change.
      if (before.batteryThresholdPct !== next.batteryThresholdPct || before.batteryClearPct !== next.batteryClearPct) {
        const watching = tx.select({
          name: conditionRule.name, low: conditionRule.thresholdPct, clear: conditionRule.clearThresholdPct,
        }).from(conditionRule).where(and(eq(conditionRule.enabled, true), eq(conditionRule.kind, "low_battery"))).all();
        for (const rule of watching) {
          const low = rule.low ?? next.batteryThresholdPct;
          const clear = rule.clear ?? next.batteryClearPct;
          if (clear > low) continue;
          const field = rule.low === null ? "batteryThresholdPct" : "batteryClearPct";
          const fix = rule.low === null ? `below ${clear}%` : `above ${low}%`;
          const message = `Choose a value ${fix} or edit “${rule.name}” in Home Assistant reminder rules.`;
          throw new ValidationError("rule_thresholds_conflict", message, { fieldErrors: { [field]: [message] } });
        }
      }
      tx.update(householdSetting)
        .set(next)
        .where(eq(householdSetting.id, HOUSEHOLD_SETTING_ID))
        .run();

      const changes: Record<string, [unknown, unknown]> = {};
      for (const [key, value] of Object.entries(next)) {
        if (key === "updatedAtMs" || key === "updatedBy") continue;
        const previous = (before as unknown as Record<string, unknown>)[key];
        if (previous !== value) changes[key] = [previous, value];
      }
      if (Object.keys(changes).length > 0) {
        writeAudit(tx, ctx, {
          entityTable: "household_setting",
          entityId: HOUSEHOLD_SETTING_ID,
          action: "updated",
          summary: `household settings updated (${Object.keys(changes).join(", ")})`,
          changes,
        });
      }
    }),
  );
  // The time zone and the reorder horizon change what nearly every page computes.
  revalidatePath("/", "layout");
  return { ok: true as const };
});

/**
 * The 3D view's background.
 *
 * Household-level, like the time zone and the notification window: the model is the household's,
 * there are two people looking at it, and a per-person viewer theme would mean the two of them
 * describing different pictures to each other over the phone. The UI says so in words.
 *
 * `{ mode: "theme" }` is stored as NULL rather than as JSON, so "we have never chosen" and "we
 * chose to follow the theme" are the same row — there is no difference worth keeping.
 */
export const updateHouseBackground = action(updateHouseBackgroundInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const before = readHouseholdRow(tx);
      const value = sameBackground(input.background, DEFAULT_HOUSE_BACKGROUND)
        ? null
        : JSON.stringify(input.background);
      if (value === before.houseBackgroundJson) return;
      tx.update(householdSetting)
        .set({ houseBackgroundJson: value, updatedAtMs: nowMs(), updatedBy: ctx.actorUserId })
        .where(eq(householdSetting.id, HOUSEHOLD_SETTING_ID))
        .run();
      writeAudit(tx, ctx, {
        entityTable: "household_setting",
        entityId: HOUSEHOLD_SETTING_ID,
        action: "updated",
        summary: `3D background set to ${input.background.mode}`,
        changes: { house_background_json: [before.houseBackgroundJson, value] },
      });
    }),
  );
  revalidatePath("/house");
  revalidatePath("/settings/household");
  return { ok: true as const };
});

/**
 * A display colour is the one profile field editable from the browser, because it is the one that
 * is purely cosmetic: it tints avatars and attribution chips and grants nothing.
 */
export const updateDisplayColor = ownerAction(updateDisplayColorInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const row = tx.select().from(user).where(eq(user.id, input.userId)).get();
      if (!row) throw new NotFoundError("user", input.userId);
      tx.update(user)
        .set({ displayColor: input.displayColor, updatedAt: new Date(nowMs()) })
        .where(eq(user.id, input.userId))
        .run();
      writeAudit(tx, ctx, {
        entityTable: "user",
        entityId: input.userId,
        action: "updated",
        summary: `display colour for ${row.name} set to ${input.displayColor ?? "the default"}`,
        changes: { display_color: [row.displayColor, input.displayColor] },
      });
    }),
  );
  revalidatePath("/settings/users");
  revalidatePath("/", "layout");
  return { ok: true as const };
});

export const addNotifyDevice = ownerAction(addNotifyDeviceInput, async (input, session) => {
  const { db } = getDb();
  const deviceId = mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const owner = tx.select().from(user).where(eq(user.id, input.userId)).get();
      if (!owner) throw new NotFoundError("user", input.userId);
      if (!isActiveMember(tx, input.userId)) throw new ValidationError("inactive_member", "Restore this member before registering a phone.");
      const existing = tx
        .select({ id: userNotifyDevice.id, userId: userNotifyDevice.userId })
        .from(userNotifyDevice)
        .where(eq(userNotifyDevice.notifyService, input.notifyService))
        .get();
      if (existing) {
        // `ux_notify_device_service` is global, not per user: one phone reaches one person, and a
        // service registered twice would double every reminder.
        throw new ValidationError(
          "notify_service_taken",
          "that notification service is already registered to somebody",
          { deviceId: existing.id },
        );
      }
      const directory = phoneServices(tx, nowMs());
      if ((input.expectedOwner !== undefined && session.user.id !== input.expectedOwner) ||
          ((input.checked || input.replace) && (!directory || !input.expectedOwner)) ||
          (directory && !directory.includes(input.notifyService)) ||
          !MOBILE_SERVICE_PATTERN.test(input.notifyService)) {
        throw new ValidationError("notify_directory_changed", "Check the current list of phones.");
      }
      const haDeviceName = directory
        ? phoneChoices(readMobileAppDevices(tx), [input.notifyService], [])[0]?.haDeviceName ?? null
        : input.haDeviceName ?? null;
      if (input.replace) {
        const previous = tx.select().from(userNotifyDevice).where(eq(userNotifyDevice.id, input.replace.id)).get();
        if (!previous || previous.userId !== input.userId || previous.notifyService !== input.replace.service ||
            previous.isActive !== input.replace.active || !previous.notifyService.startsWith("notify.mobile_app_") ||
            directory?.includes(previous.notifyService)) {
          throw new ValidationError("notify_directory_changed", "The original phone changed. Review it again.");
        }
        // Never redirect a send already in flight, or rewrite attempts, nonces or historical clears.
        if (tx.select({ id: haNotifyCommand.id }).from(haNotifyCommand).where(and(
          eq(haNotifyCommand.notifyService, previous.notifyService), eq(haNotifyCommand.state, "claimed"),
        )).get()) throw new ValidationError("notify_sending", "A reminder is in flight. Try again shortly.");
        tx.update(userNotifyDevice).set({ label: input.label, notifyService: input.notifyService, haDeviceName })
          .where(eq(userNotifyDevice.id, previous.id)).run();
        writeAudit(tx, ctx, {
          entityTable: "user_notify_device", entityId: previous.id, action: "updated",
          summary: `Reminder phone changed for ${owner.name}`,
          changes: { notify_service: [previous.notifyService, input.notifyService], label: [previous.label, input.label] },
        });
        if (previous.isActive) resolveMissingNotifyDeviceAlerts(tx, ctx, input.userId);
        return previous.id;
      }
      const id = newId();
      tx.insert(userNotifyDevice)
        .values({
          id,
          userId: input.userId,
          label: input.label,
          notifyService: input.notifyService,
          haDeviceName,
          isActive: true,
          createdAtMs: nowMs(),
          createdBy: ctx.actorUserId,
        })
        .run();
      writeAudit(tx, ctx, {
        entityTable: "user_notify_device",
        entityId: id,
        action: "created",
        summary: `${input.label} (${input.notifyService}) added for ${owner.name}`,
      });
      resolveMissingNotifyDeviceAlerts(tx, ctx, input.userId);
      return id;
    }),
  );
  revalidatePath("/settings/users");
  revalidatePath("/settings/system");
  return { deviceId };
});

export const setNotifyDeviceActive = ownerAction(setNotifyDeviceActiveInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const row = tx
        .select()
        .from(userNotifyDevice)
        .where(eq(userNotifyDevice.id, input.deviceId))
        .get();
      if (!row) throw new NotFoundError("user_notify_device", input.deviceId);
      if (input.isActive && !isActiveMember(tx, row.userId)) throw new ValidationError("inactive_member", "Restore this member before enabling reminders.");
      tx.update(userNotifyDevice)
        .set({ isActive: input.isActive })
        .where(eq(userNotifyDevice.id, input.deviceId))
        .run();
      writeAudit(tx, ctx, {
        entityTable: "user_notify_device",
        entityId: input.deviceId,
        action: "updated",
        summary: `${row.label} ${input.isActive ? "enabled" : "muted"}`,
        changes: { is_active: [row.isActive, input.isActive] },
      });
      if (input.isActive) resolveMissingNotifyDeviceAlerts(tx, ctx, row.userId);
    }),
  );
  revalidatePath("/settings/users");
  if (input.isActive) revalidatePath("/settings/system");
  return { ok: true as const };
});

export const removeNotifyDevice = ownerAction(removeNotifyDeviceInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const row = tx
        .select()
        .from(userNotifyDevice)
        .where(eq(userNotifyDevice.id, input.deviceId))
        .get();
      if (!row) throw new NotFoundError("user_notify_device", input.deviceId);
      tx.delete(userNotifyDevice).where(eq(userNotifyDevice.id, input.deviceId)).run();
      writeAudit(tx, ctx, {
        entityTable: "user_notify_device",
        entityId: input.deviceId,
        action: "deleted",
        summary: `${row.label} (${row.notifyService}) removed`,
      });
    }),
  );
  revalidatePath("/settings/users");
  return { ok: true as const };
});

/**
 * Acknowledge an alert: "I have seen this", not "this is fixed".
 *
 * `resolved_at_ms` stays null, so the partial unique index keeps deduplicating and the worker will
 * re-raise nothing. Only the condition that caused it going away resolves it — a human ticking a
 * box does not make a battery full.
 */
export const acknowledgeAlert = action(acknowledgeAlertInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const ids = "alertId" in input ? [input.alertId] : input.alertIds;
      const rows = tx.select({ alert: appAlert, assetId: assetHaLink.assetId }).from(appAlert)
        .leftJoin(assetHaLink, eq(assetHaLink.id, appAlert.entityId)).where(inArray(appAlert.id, ids)).all();
      if ("alertId" in input && !rows.length) throw new NotFoundError("app_alert", input.alertId);
      if ("assetId" in input && (rows.length !== ids.length || rows.some(({ alert, assetId }) =>
        assetId !== input.assetId || alert.kind !== "ha_link_missing" ||
        alert.severity !== "warning" || alert.entityTable !== "asset_ha_link"
      ))) throw new ValidationError("alert_group_changed");

      if ("routineConnections" in input) {
        // Recompute the same bounded card inside this transaction. A new condition rule,
        // a new warning or a different page can change which links are routine.
        const limit = input.page ? 50 : 8;
        const offset = ((input.page ?? 1) - 1) * limit;
        const current = readAlerts(tx, limit, { bell: true, unseenOnly: true, offset })
          .filter(row => (row.connectionUnits ?? 0) > 1);
        const expected = new Set(ids);
        if (expected.size !== ids.length || current.length !== ids.length ||
            current.some(row => !expected.has(row.id))) {
          throw new ValidationError("alert_group_changed");
        }
      }

      // Do not swallow a new warning on the same unit or reassign another reader's acknowledgement.
      const at = nowMs();
      for (const { alert } of rows) {
        if (alert.acknowledgedAtMs !== null || alert.resolvedAtMs !== null) continue;
        tx.update(appAlert)
          .set({ acknowledgedAtMs: at, acknowledgedBy: ctx.actorUserId })
          .where(eq(appAlert.id, alert.id))
          .run();
        writeAudit(tx, ctx, {
          entityTable: "app_alert",
          entityId: alert.id,
          action: "acknowledged",
          summary: `alert acknowledged: ${alert.title}`,
        });
      }
    }),
  );
  revalidatePath("/today");
  revalidatePath("/settings/system");
  return { ok: true as const };
});
