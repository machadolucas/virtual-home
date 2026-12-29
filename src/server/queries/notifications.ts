import "server-only";
import { phoneServices } from "@/server/ha/notifyDirectory";
import { haNotifyCommand, notificationRecipientState, userNotifyDevice } from "@/db/schema";
import { and, count, isNull, eq, gt, inArray, sql } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { mcpRequest, mcpConnection } from "@/db/schema/mcp";
import { appAlert } from "@/db/schema/inventory";
import { householdTimezone } from "./settings/household";
import { countBellGroups, openAlertFilter, readAlerts } from "./settings/system";
import { loadMaintenanceHealth } from "./maintenance/status";

export function alertHref(alert: { kind: string; entityTable?: string | null; entityId?: string | null; linkedAssetId?: string | null }): string {
  if (alert.kind === "worker_outage" && alert.entityTable === "maintenance_occurrence" && alert.entityId) {
    return `/tasks/${encodeURIComponent(alert.entityId)}?view=record-work`;
  }
  if (alert.kind === "ha_link_missing" && alert.linkedAssetId) return `/equipment/${encodeURIComponent(alert.linkedAssetId)}?tab=connections${alert.entityTable === "asset_ha_link" && alert.entityId ? `&link=${encodeURIComponent(alert.entityId)}` : ""}`;
  const routes: Record<string, string> = { asset: "/equipment/", part: "/supplies/", maintenance_occurrence: "/tasks/", maintenance_plan: "/plans/", project: "/projects/" };
  if (alert.entityTable && alert.entityId && routes[alert.entityTable]) return routes[alert.entityTable] + encodeURIComponent(alert.entityId);
  if (alert.kind === "integrity") return "/settings/system/integrity";
  if (alert.kind === "model_reconciliation") return "/settings/model";
  if (alert.kind.startsWith("ha_") || alert.kind === "stale_sensor") return "/settings/home-assistant";
  if (alert.kind === "notify_device_missing") return "/settings/users";
  return "/settings/system";
}

export function countOpenAlerts(db: Db, unseenOnly = false): number {
  return db.select({ n: count() }).from(appAlert)
    .where(openAlertFilter(unseenOnly))
    .get()?.n ?? 0;
}

export interface NotificationPageOptions {
  /** Bell uses eight; the full page uses fifty. */
  bell?: boolean;
  limit?: number;
  page?: number;
  includeAcknowledged?: boolean;
}

/** Relate a transport failure to the original recipient's current phone. Keep the error
 * and its seen state on the same alert. Never expose the service list in the bell. */
function missingPhones(db: Db, ids: string[], now: number) {
  const result = new Map<string, { label: string; href: string; clear: boolean }>();
  if (!ids.length) return result;
  const phones = phoneServices(db, now);
  if (!phones) return result;
  const rows = db.select({
    alert: appAlert.id, id: userNotifyDevice.id, label: userNotifyDevice.label,
    service: haNotifyCommand.notifyService, kind: haNotifyCommand.kind,
  }).from(appAlert)
    .innerJoin(haNotifyCommand, eq(appAlert.entityId, haNotifyCommand.id))
    .innerJoin(notificationRecipientState, eq(haNotifyCommand.recipientStateId, notificationRecipientState.id))
    .innerJoin(userNotifyDevice, and(eq(haNotifyCommand.notifyService, userNotifyDevice.notifyService),
      eq(notificationRecipientState.recipientUserId, userNotifyDevice.userId)))
    .where(and(inArray(appAlert.id, ids), eq(appAlert.entityTable, "ha_notify_command"),
      eq(appAlert.dedupeKey, sql`'notify_abandoned:' || ${haNotifyCommand.id}`),
      eq(haNotifyCommand.state, "abandoned"), eq(userNotifyDevice.isActive, true))).all();
  for (const row of rows) {
    if (row.service.startsWith("notify.mobile_app_") && !phones.includes(row.service)) {
      result.set(row.alert, { href: `/settings/users#phone-${encodeURIComponent(row.id)}`,
        label: row.label, clear: row.kind === "clear" });
    }
  }
  return result;
}

export function notificationSnapshot(options: NotificationPageOptions = {}) {
  const db = getDb().db;
  const nowMs = Date.now();
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 50)));
  const includeAcknowledged = options.includeAcknowledged ?? false;
  const countItems = options.bell ? countBellGroups : countOpenAlerts;
  const total = countItems(db, !includeAcknowledged);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.max(1, Math.min(pages, Math.trunc(options.page ?? 1)));
  // Apply unseen filtering before the limit, so old unseen alerts cannot disappear behind newer seen ones.
  const rows = readAlerts(db, limit, { offset: (page - 1) * limit, bell: options.bell, unseenOnly: !includeAcknowledged });
  const missing = missingPhones(db, rows.filter(row => row.kind === "worker_outage" && row.entityTable === "ha_notify_command").map(row => row.id), nowMs);
  const alerts = rows.map(row => {
    const phone = missing.get(row.id);
    return phone ? {
      ...row, href: phone.href, title: `Reminders can’t reach ${phone.label}`,
      body: "Home Assistant no longer lists this phone. A household owner can reconnect it in Users." +
        (phone.clear ? " Dismiss the old reminder on the phone if it’s still visible." : ""),
    } : { ...row, href: alertHref(row) };
  });
  const health = loadMaintenanceHealth(db, nowMs);
  const liveIssue = health.kind === "ok" ? null : { title: health.title, body: health.consequence ?? health.detail, href: health.href };
  const unseen = includeAcknowledged ? countItems(db, true) : total;
  // Household members are peers. Match the review page by counting every active connection's requests.
  const pending = db.select({ n: count() }).from(mcpRequest).innerJoin(mcpConnection, eq(mcpRequest.connectionId, mcpConnection.id)).where(and(isNull(mcpConnection.revokedAtMs), gt(mcpConnection.expiresAtMs, nowMs), eq(mcpRequest.state, "pending"), gt(mcpRequest.expiresAtMs, nowMs))).get()?.n ?? 0;
  return { alerts, unseen, pending, liveIssue, timezone: householdTimezone(db), nowMs, total, page, pages, limit, includeAcknowledged, hasPrevious: page > 1, hasNext: page < pages };
}
export type NotificationSnapshot = ReturnType<typeof notificationSnapshot>;
